import { spawn, type ChildProcess } from "node:child_process";
import { loadConfig, secretVariables } from "@soda/runtime";

/**
 * `soda start`: the web app and the scanner on one machine or in one container, as two processes.
 * They're separate so a scan can't stall the UI, and so the process that faces the network never
 * holds the scanner's credential. If either stops, both stop, and the service manager restarts them.
 */
export async function start(o: { open?: boolean }): Promise<number> {
  const withSecrets = { ...process.env };
  const config = loadConfig(); // stops here if the settings are wrong; also strips secrets from process.env
  const withoutSecrets = { ...process.env };
  for (const k of [...secretVariables, "SODA_CERT_PATH", "CREDENTIALS_DIRECTORY"]) delete withoutSecrets[k];
  // Azure storage credentials are for storage, not scanning, so the web app keeps them.
  // The Tailscale key is the web app's, not the scanner's.
  for (const k of ["SODA_STORAGE_CONNECTION_STRING", "AZURE_CLIENT_SECRET", "AZURE_CLIENT_CERTIFICATE_PASSWORD", "TS_AUTHKEY"]) if (withSecrets[k]) withoutSecrets[k] = withSecrets[k];

  delete withSecrets.TS_AUTHKEY;

  const run = (command: string, env: NodeJS.ProcessEnv) => spawn(process.execPath, [...process.execArgv, process.argv[1]!, command], { stdio: ["ignore", "inherit", "inherit"], env: { ...env, SODA_HOME: config.home }, windowsHide: true });
  const children: ChildProcess[] = [run("serve", withoutSecrets), run("worker", withSecrets)];

  const url = `http://localhost:${config.port}`;
  process.stderr.write(`SODA is starting at ${url}\nData folder: ${config.home}\nPress Ctrl+C to stop.\n`);
  if (o.open) void openWhenReady(url, config.port);

  return new Promise((resolve) => {
    let stopping = false;
    let left = children.length;
    let exit = 0;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
      setTimeout(() => children.forEach((c) => c.exitCode === null && c.kill("SIGKILL")), 8_000).unref();
    };
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, stop);
    for (const c of children)
      c.on("exit", (code) => {
        if (!stopping) exit = code || 1; // nobody asked it to stop
        stop();
        if (--left === 0) resolve(exit);
      });
  });
}

async function openWhenReady(url: string, port: number) {
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false);
    if (ok) {
      const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
      spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
