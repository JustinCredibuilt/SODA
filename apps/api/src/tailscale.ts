import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SodaError, redact, type Logger } from "@soda/core";
import type { SodaConfig } from "@soda/runtime";

/**
 * Puts SODA on your Tailscale network, and only there, using Tailscale's own programs:
 *   tailscaled        keeps the connection. Userspace networking, so no VPN device or privileges.
 *   tailscale up      signs in with a key, an OAuth client secret or the host's own identity
 *   tailscale serve   https://<name>.<tailnet>.ts.net → SODA on 127.0.0.1
 * Docs: https://tailscale.com/docs/concepts/userspace-networking
 *       https://tailscale.com/docs/reference/tailscale-cli/serve
 */
export interface Tailscale {
  /** Resolves with the address once SODA can be reached; rejects if that can't work. */
  ready: Promise<string>;
  /** Resolves if tailscaled stops by itself. */
  exited: Promise<string>;
  stop(): Promise<void>;
}

interface Status {
  BackendState?: string;
  Self?: { DNSName?: string };
}

export function startTailscale(c: SodaConfig, logger: Logger, timing = { poll: 500, nameRetry: 15_000 }): Tailscale {
  const bin = (name: string) => join(c.tailscaleBin, name);
  if (!existsSync(bin("tailscaled")) || !existsSync(bin("tailscale")))
    throw new SodaError("VALIDATION", `SODA_TAILSCALE_HOSTNAME is set, but Tailscale isn't in ${c.tailscaleBin}. It's included in SODA's container images; on an ordinary computer, install Tailscale and use \`tailscale serve ${c.port}\` instead.`);
  const inMemory = c.tailscaleState === "mem:";
  const run = mkdtempSync(join(tmpdir(), "soda-ts-")); // owner-only
  const stateDir = inMemory ? run : c.tailscaleState;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const socket = join(run, "tailscaled.sock");
  // takeSecret already removed the key from process.env; HOME keeps Tailscale out of a read-only home folder.
  const env = { ...process.env, HOME: stateDir };

  const daemon = spawn(bin("tailscaled"), ["--tun=userspace-networking", `--statedir=${stateDir}`, ...(inMemory ? ["--state=mem:"] : []), `--socket=${socket}`, "--port=0"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let recent: string[] = [];
  for (const s of [daemon.stdout, daemon.stderr])
    s.setEncoding("utf8").on("data", (t: string) => {
      const lines = t.split("\n").filter(Boolean);
      recent = [...recent, ...lines].slice(-20);
      for (const line of lines) logger.debug("tailscaled", { line });
    });
  let stopping = false;
  let gone = false;
  const exited = new Promise<string>((resolve) => {
    const end = (why: string) => {
      gone = true;
      if (stopping) return;
      logger.error("Tailscale stopped", { why, recent });
      resolve(why);
    };
    daemon.once("error", (e) => end(e.message));
    daemon.once("exit", (code, signal) => end(`exit ${code ?? signal}`));
  });

  const cli = (args: string[], timeout = 60_000) =>
    new Promise<string>((resolve, reject) => {
      const p = execFile(bin("tailscale"), [`--socket=${socket}`, ...args], { env, timeout }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        reject(new SodaError("UNAVAILABLE", `tailscale ${args[0]} failed: ${redact((stderr + stdout).trim() || (err.killed ? `no answer in ${timeout / 1000} s` : err.message)).slice(0, 600)}`));
      });
      p.stdin?.end(); // never wait for someone to type
    });
  const status = async () => JSON.parse(await cli(["status", "--json"], 10_000)) as Status;

  const up = async () => {
    const args = ["up", `--hostname=${c.tailscaleHostname}`, "--timeout=60s"];
    let keyFile: string | undefined;
    const key = c.tailscaleAuthKey?.reveal();
    // OAuth clients and workload identities sign in as a tag. A plain auth key has its tags built in.
    if (c.tailscaleClientId || key?.startsWith("tskey-client-") || c.tailscaleTag) args.push(`--advertise-tags=${c.tailscaleTag ?? "tag:soda"}`);
    if (c.tailscaleClientId) args.push(`--client-id=${c.tailscaleClientId}`, `--audience=${c.tailscaleAudience}`);
    else if (key?.startsWith("file:")) args.push(`--auth-key=${key}`);
    else if (key) {
      // On the command line every process could read it, so hand it over in an owner-only file that exists for this one call.
      keyFile = join(run, "key");
      writeFileSync(keyFile, key, { mode: 0o600 });
      args.push(`--auth-key=file:${keyFile}`);
    }
    try {
      await cli(args, 90_000);
    } finally {
      if (keyFile) rmSync(keyFile, { force: true });
    }
  };

  const connect = async (): Promise<string> => {
    // Wait until tailscaled answers and knows whether it's already signed in (saved state).
    let s: Status = {};
    for (let i = 0; i < 60 && !gone; i++) {
      s = await status().catch(() => ({}));
      if (s.BackendState && !["NoState", "Starting"].includes(s.BackendState)) break;
      await sleep(timing.poll);
    }
    if (gone) throw new SodaError("UNAVAILABLE", `tailscaled stopped: ${redact(recent.slice(-3).join(" | "))}`);
    if (!s.BackendState) throw new SodaError("UNAVAILABLE", "tailscaled doesn't answer");
    if (s.BackendState === "Running") await cli(["set", `--hostname=${c.tailscaleHostname}`]);
    else {
      if (!c.tailscaleAuthKey && !c.tailscaleClientId) throw new SodaError("VALIDATION", "SODA isn't signed in to Tailscale yet: set TS_AUTHKEY, or TS_CLIENT_ID and TS_AUDIENCE (docs/tailscale.md)");
      await up();
    }

    // The name is part of the address registered in Entra. During an update the old container may still
    // hold it, and Tailscale then adds a number; without saved state, wait for the old one to leave.
    let name = dnsName(await status());
    for (let i = 0; inMemory && !hasName(name, c.tailscaleHostname!) && i < 40 && !stopping; i++) {
      logger.info("Tailscale name still in use, trying again", { wanted: c.tailscaleHostname, got: name });
      await cli(["logout"]);
      await sleep(timing.nameRetry);
      await up();
      name = dnsName(await status());
    }
    if (!name) throw new SodaError("UNAVAILABLE", "Tailscale gave this machine no DNS name. Turn on MagicDNS in the Tailscale admin console.");
    if (!hasName(name, c.tailscaleHostname!)) logger.warn("another machine in your tailnet has this name", { wanted: c.tailscaleHostname, got: name });

    // First use needs HTTPS certificates switched on for the tailnet; the error text has the link.
    await cli(["serve", "--bg", "--yes", "--https=443", `http://127.0.0.1:${c.port}`]);
    const url = `https://${name}`;
    logger.info("on Tailscale", { url, redirectUris: [`${url}/`, `${url}/blank.html`] });
    return url;
  };

  const ready = connect();
  ready.catch(() => undefined); // the caller may look later
  return {
    ready,
    exited,
    async stop() {
      if (stopping) return;
      stopping = true;
      if (!gone) {
        // Without saved state this machine can't come back, so free its name for the next one.
        if (inMemory) await cli(["logout"], 5_000).catch(() => undefined);
        const done = new Promise((r) => daemon.once("exit", r));
        daemon.kill("SIGTERM");
        await Promise.race([done, sleep(2_000)]);
        if (daemon.exitCode === null) daemon.kill("SIGKILL");
      }
      rmSync(run, { recursive: true, force: true });
    },
  };
}

const dnsName = (s: Status) => (s.Self?.DNSName ?? "").replace(/\.$/, "");
const hasName = (dns: string, hostname: string) => dns.split(".")[0] === hostname;
