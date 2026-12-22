import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "@soda/api";
import { silentLogger } from "@soda/core";
import { loadConfig } from "@soda/runtime";
import { startTailscale } from "../apps/api/src/tailscale.ts";

/**
 * Stand-ins for Tailscale's two programs. They keep state in a folder and log how they were called,
 * so this checks what SODA runs and how it reacts, not Tailscale itself.
 */
function fakeTailscale(dir: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tailscaled"), `#!/bin/sh
echo "tailscaled $*" >> "${dir}/calls"
env | grep -c tskey >> "${dir}/env"
[ -f "${dir}/crash" ] && { echo "cannot start: no space" >&2; exit 3; }
trap 'echo stopped >> "${dir}/calls"; exit 0' TERM
while :; do sleep 0.05; done
`);
  writeFileSync(join(bin, "tailscale"), `#!/bin/sh
shift
echo "$*" >> "${dir}/calls"
env | grep -c tskey >> "${dir}/env"
case "$1" in
  status) if [ -f "${dir}/in" ]; then echo '{"BackendState":"Running","Self":{"DNSName":"'$(cat "${dir}/in")'.tail1234.ts.net."}}'; else echo '{"BackendState":"NeedsLogin"}'; fi ;;
  up) [ -f "${dir}/badkey" ] && { echo "invalid key: tskey-auth-abc123-SECRETPART not valid" >&2; exit 1; }
      for a in "$@"; do case "$a" in --auth-key=file:*) f=\${a#--auth-key=file:}; cp "$f" "${dir}/key-seen"; stat -c %a "$f" > "${dir}/key-mode";; esac; done
      if [ -f "${dir}/taken" ]; then echo soda-1 > "${dir}/in"; rm "${dir}/taken"; else echo soda > "${dir}/in"; fi ;;
  logout) rm -f "${dir}/in" ;;
  serve) [ -f "${dir}/nohttps" ] && { echo "Serve is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/serve?node=x" >&2; exit 1; }; exit 0 ;;
esac
`);
  for (const f of ["tailscaled", "tailscale"]) chmodSync(join(bin, f), 0o755);
  return { bin, calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter((l) => !l.startsWith("status")), flag: (n: string) => writeFileSync(join(dir, n), "") };
}

const TENANT = "11111111-2222-3333-4444-555555555555";
const fast = { poll: 20, nameRetry: 20 };
let saved: NodeJS.ProcessEnv;
let dir: string;
let fake: ReturnType<typeof fakeTailscale>;

describe.skipIf(process.platform === "win32")("Tailscale", () => {
  beforeEach(() => {
    saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (/^(SODA_|ENTRA_|GRAPH_|AZURE_|TS_)/.test(k)) delete process.env[k];
    dir = mkdtempSync(join(tmpdir(), "soda-tstest-"));
    fake = fakeTailscale(dir);
    Object.assign(process.env, { SODA_HOME: join(dir, "home"), SODA_TAILSCALE_HOSTNAME: "soda", SODA_TAILSCALE_BIN: fake.bin, ENTRA_TENANT_ID: TENANT, ENTRA_PORTAL_CLIENT_ID: TENANT });
  });
  afterEach(() => {
    process.env = saved;
  });

  // First: once read, a key stays in memory for the life of the process.
  it("on Azure, signs in with the managed identity, waits for its name, and leaves when it stops", async () => {
    Object.assign(process.env, { SODA_TAILSCALE_STATE: "mem:", TS_CLIENT_ID: "abc?ephemeral=true&preauthorized=true", TS_AUDIENCE: TENANT });
    fake.flag("taken"); // the previous container is still connected as "soda"
    const ts = startTailscale(loadConfig(), silentLogger, fast);
    expect(await ts.ready).toBe("https://soda.tail1234.ts.net");
    await ts.stop();
    const calls = fake.calls();
    const up = `up --hostname=soda --timeout=60s --advertise-tags=tag:soda --client-id=abc?ephemeral=true&preauthorized=true --audience=${TENANT}`;
    expect(calls[0]).toContain("--state=mem:");
    expect(calls.slice(1)).toEqual([up, "logout", up, "serve --bg --yes --https=443 http://127.0.0.1:8080", "logout", "stopped"]);
  });

  it("joins with an auth key, serves SODA, and never exposes the key", async () => {
    process.env.TS_AUTHKEY = "tskey-auth-abc123-SECRETPART";
    const c = loadConfig();
    const ts = startTailscale(c, silentLogger, fast);
    expect(await ts.ready).toBe("https://soda.tail1234.ts.net");
    await ts.stop();
    const calls = fake.calls();
    expect(calls[0]).toMatch(/^tailscaled --tun=userspace-networking --statedir=.*home\/tailscale --socket=/);
    expect(calls[1]).toMatch(/^up --hostname=soda --timeout=60s --auth-key=file:/); // no tag: the key has its own
    expect(calls.slice(2)).toEqual(["serve --bg --yes --https=443 http://127.0.0.1:8080", "stopped"]); // saved state: no logout
    expect(calls.join()).not.toContain("tskey");
    expect(readFileSync(join(dir, "env"), "utf8")).not.toMatch(/[1-9]/); // nor in any child's environment
    expect(readFileSync(join(dir, "key-seen"), "utf8")).toBe("tskey-auth-abc123-SECRETPART");
    expect(readFileSync(join(dir, "key-mode"), "utf8").trim()).toBe("600");
    expect(existsSync(calls[1]!.split("file:")[1]!)).toBe(false);
  });

  it("with saved state, reconnects without a key", async () => {
    writeFileSync(join(dir, "in"), "soda");
    const ts = startTailscale({ ...loadConfig(), tailscaleAuthKey: undefined }, silentLogger, fast);
    await ts.ready;
    await ts.stop();
    expect(fake.calls().slice(1, 3)).toEqual(["set --hostname=soda", "serve --bg --yes --https=443 http://127.0.0.1:8080"]);
  });

  it("says what's wrong, without the key", async () => {
    process.env.TS_AUTHKEY = "tskey-auth-abc123-SECRETPART";
    const c = loadConfig();
    fake.flag("badkey");
    let ts = startTailscale(c, silentLogger, fast);
    const e = await ts.ready.catch((x: Error) => x.message);
    expect(e).toMatch(/tailscale up failed: invalid key/);
    expect(e).not.toContain("SECRETPART");
    await ts.stop();

    writeFileSync(join(dir, "in"), "soda");
    fake.flag("nohttps");
    ts = startTailscale(c, silentLogger, fast);
    await expect(ts.ready).rejects.toThrow(/To enable, visit: https:\/\/login\.tailscale\.com/);
    await ts.stop();

    fake.flag("crash");
    ts = startTailscale(c, silentLogger, fast);
    await expect(ts.ready).rejects.toThrow(/tailscaled stopped: cannot start: no space/);
    expect(await ts.exited).toBe("exit 3");
    expect(() => startTailscale({ ...c, tailscaleBin: dir }, silentLogger)).toThrow(/isn't in/);
  });

  it("refuses unsafe or half-finished settings", () => {
    process.env.SODA_DEV_AUTH_ROLE = "admin";
    expect(() => loadConfig()).toThrow(/everyone on your Tailscale network/);
    delete process.env.SODA_DEV_AUTH_ROLE;
    process.env.TS_CLIENT_ID = "abc";
    expect(() => loadConfig()).toThrow(/go together/);
    delete process.env.TS_CLIENT_ID;
    process.env.SODA_TAILSCALE_HOSTNAME = "soda; reboot";
    expect(() => loadConfig()).toThrow(/short name/);
  });

  it("outside the tailnet, only health checks answer", async () => {
    writeFileSync(join(dir, "in"), "soda");
    const { server, close } = await startServer({ port: 0, host: "0.0.0.0" });
    const { port } = server.address() as { port: number };
    const outside = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
    const get = async (host: string, path: string) => (await fetch(`http://${host}:${port}${path}`)).status;
    expect(await get("127.0.0.1", "/auth-config")).toBe(200); // as `tailscale serve` connects
    if (outside) {
      expect(await get(outside, "/healthz")).toBe(200);
      for (const p of ["/auth-config", "/", "/api/me", "/mcp"]) expect(await get(outside, p)).toBe(404);
    }
    await close();
  });
});
