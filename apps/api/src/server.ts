import { serve, type ServerType } from "@hono/node-server";
import { SodaError, redact, type Role } from "@soda/core";
import { createRuntime, isLoopback, type SodaConfig } from "@soda/runtime";
import { createApp } from "./app.ts";
import { createAuthenticator } from "./auth.ts";
import { startTailscale } from "./tailscale.ts";

/** Start the HTTP API (UI + /api + /mcp). Used by the container entry point and `soda serve`. */
export async function startServer(overrides: Partial<SodaConfig> = {}): Promise<{ server: ServerType; failed: Promise<string>; close: () => Promise<void> }> {
  const rt = createRuntime({ component: "api", config: { snapshotPollSeconds: 60, ...overrides } });
  const c = rt.config;
  if (c.devAuthRole && !isLoopback(c.host) && !c.devAuthAllowNetwork)
    throw new SodaError("VALIDATION", `Sign-in is off (SODA_DEV_AUTH_ROLE) but SODA_HOST=${c.host} would let other computers in. Set up Entra sign-in, or listen on 127.0.0.1.`);
  if (!c.devAuthRole && !(c.tenantId && c.portalClientId))
    throw new SodaError("VALIDATION", "Choose how people sign in: set ENTRA_TENANT_ID and ENTRA_PORTAL_CLIENT_ID for Microsoft Entra ID, or SODA_DEV_AUTH_ROLE=admin to use SODA on this computer only, without sign-in.");
  // Entra also signs people in with a domain name here, but its tokens carry the ID, so every one would be refused.
  for (const [name, v] of [["ENTRA_TENANT_ID", c.tenantId], ["ENTRA_PORTAL_CLIENT_ID", c.portalClientId]] as const)
    if (!c.devAuthRole && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v!)) throw new SodaError("VALIDATION", `${name} must be the ID (like 1a2b3c4d-…), not a name. It's '${v}'.`);
  if (c.devAuthRole) rt.logger.warn("DEV AUTH ENABLED: requests without a token are accepted", { role: c.devAuthRole });
  const app = createApp({
    service: rt.service,
    logger: rt.logger,
    localOnly: !!c.devAuthRole,
    tailnetOnly: !!c.tailscaleHostname,
    staticDir: c.staticDir,
    startupSoundFile: c.startupSoundFile,
    publicAuth: c.devAuthRole ? { mode: "dev" } : c.authMethod === "easy-auth" ? { mode: "easy-auth" } : { mode: "entra", tenantId: c.tenantId, clientId: c.portalClientId },
    authenticate: createAuthenticator({ logger: rt.logger, easyAuth: c.authMethod === "easy-auth", tenantId: c.tenantId, clientId: c.portalClientId, readerRole: c.readerRole, adminRole: c.adminRole, devRole: c.devAuthRole as Role | undefined }),
  });
  // Load the current snapshot in the background so the first request is fast.
  rt.snapshots.ensure().catch((e) => rt.logger.info("no snapshot loaded at start-up", { reason: e instanceof Error ? e.message : String(e) }));
  const server = serve({ fetch: app.fetch, port: c.port, hostname: c.host });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new SodaError("CONFLICT", `Port ${c.port} is already in use. Set PORT to another one.`) : e));
  });
  rt.logger.info("listening", { host: c.host, port: c.port });
  const tailscale = c.tailscaleHostname ? startTailscale(c, rt.logger) : null;
  return {
    server,
    /** Resolves if SODA is running but can't be reached. */
    failed: tailscale ? Promise.race([tailscale.exited, tailscale.ready.then(() => new Promise<never>(() => undefined), (e: Error) => e.message)]) : new Promise(() => undefined),
    close: async () => {
      await tailscale?.stop();
      const closed = new Promise<void>((r) => server.close(() => r()));
      if ("closeAllConnections" in server) server.closeAllConnections();
      await closed;
      await rt.close();
    },
  };
}

/** startServer, stopping cleanly on Ctrl+C or when the container/service manager asks. */
export async function runServer(overrides: Partial<SodaConfig> = {}): Promise<void> {
  const { close, failed } = await startServer(overrides);
  const stop = (code: number) => void close().finally(() => process.exit(code));
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop(0));
  // Nobody can reach SODA without Tailscale: say why and stop, so the host restarts it.
  void failed.then((why) => {
    process.stderr.write(`soda: Tailscale: ${redact(why)}\n`);
    stop(1);
  });
}
