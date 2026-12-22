import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { silentLogger, type Caller } from "@soda/core";
import { createRuntime, type Runtime } from "@soda/runtime";
import { SyntheticTenantSource, runScan } from "@soda/scanner";
import { createApp, createAuthenticator } from "@soda/api";
import { createMcpServer } from "@soda/mcp";

const json = (r: Response): Promise<any> => r.json();

let rt: Runtime;
let app: ReturnType<typeof createApp>;
let devApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "soda-fd-"));
  rt = createRuntime({ component: "test", logger: silentLogger, config: { home, sqliteFile: join(home, "meta.db"), fsRoot: join(home, "lake"), queueDir: join(home, "queue"), cacheDir: join(home, "cache"), tempDir: join(home, "work"), metaStore: "sqlite", blobStore: "fs", scanLauncher: "local" } });
  await runScan({ scanId: "20261214T090000Z-fd0001", depth: ["structure", "content", "permissions"], mode: "full", scope: { kind: "all" }, trigger: "test", requestedBy: "test", source: new SyntheticTenantSource({ items: 8_000 }), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger, asOf: new Date("2026-12-14T09:00:00Z") });
  // Real token validation path with a local key instead of Entra's JWKS
  app = createApp({ service: rt.service, logger: silentLogger, authenticate: createAuthenticator({ readerRole: "SODA.Reader", adminRole: "SODA.Admin" }) });
  devApp = createApp({ service: rt.service, logger: silentLogger, authenticate: createAuthenticator({ readerRole: "SODA.Reader", adminRole: "SODA.Admin", devRole: "reader" }) });
});

afterAll(async () => rt?.close());

describe("HTTP API", () => {
  it("requires sign-in", async () => {
    const r = await app.request("/api/overview/get");
    expect(r.status).toBe(401);
    expect((await json(r)).error.code).toBe("UNAUTHENTICATED");
    expect((await app.request("/healthz")).status).toBe(200);
    expect((await json(await app.request("/readyz"))).ready).toBe(true);
  });

  it("serves operations over GET with query parameters", async () => {
    const r = await devApp.request("/api/sites/list?kind=onedrive&limit=3&sort=storage");
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body.items.length).toBe(3);
    expect(body.items.every((s: any) => s.kind === "onedrive")).toBe(true);
    const next = await devApp.request(`/api/sites/list?kind=onedrive&limit=3&sort=storage&cursor=${body.nextCursor}`);
    expect((await json(next)).items[0].site_key).not.toBe(body.items[0].site_key);
    const ops = await json(await devApp.request("/api/ops"));
    expect(ops.find((o: any) => o.name === "scans.request")).toBeUndefined(); // reader can't see admin ops
    expect(ops.find((o: any) => o.name === "files.largest").input.properties.limit.type).toBe("integer");
  });

  it("serves the web UI's public sign-in config and optional startup sound", async () => {
    const dir = mkdtempSync(join(tmpdir(), "soda-web-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>SODA</title>");
    const wav = join(dir, "chime.wav");
    writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
    const entra = createApp({ service: rt.service, logger: silentLogger, staticDir: dir, startupSoundFile: wav, publicAuth: { mode: "entra", tenantId: "t1", clientId: "c1" }, authenticate: createAuthenticator({ readerRole: "SODA.Reader", adminRole: "SODA.Admin" }) });
    const cfg = await entra.request("/auth-config");
    expect(cfg.status).toBe(200); // public: needed before sign-in
    expect(await json(cfg)).toEqual({ mode: "entra", tenantId: "t1", clientId: "c1", startupSound: true });
    const snd = await entra.request("/startup-sound");
    expect(snd.headers.get("content-type")).toBe("audio/wav");
    const page = await entra.request("/sites/12?tab=access"); // client-side route falls back to the SPA
    expect(await page.text()).toContain("<title>SODA</title>");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-src 'self' https://login.microsoftonline.com");
    expect(csp).toContain("frame-ancestors 'none'");
    expect((await entra.request("/api/overview/get")).status).toBe(401); // the API itself still needs a token
    // A non-audio file is never served as the startup sound
    const bad = createApp({ service: rt.service, logger: silentLogger, startupSoundFile: join(dir, "index.html"), authenticate: createAuthenticator({ readerRole: "SODA.Reader", adminRole: "SODA.Admin" }) });
    expect((await bad.request("/startup-sound")).status).toBe(404);
    expect((await json(await bad.request("/auth-config"))).startupSound).toBe(false);
  });

  it("maps errors to HTTP status codes", async () => {
    expect((await devApp.request("/api/sites/get?siteKey=9999999")).status).toBe(404);
    expect((await devApp.request("/api/sites/get?siteKey=x")).status).toBe(400);
    expect((await devApp.request("/api/scans/request", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await devApp.request("/api/settings/update?staleDays=100")).status).toBe(400); // write via GET refused
  });

  it("exports CSV across pages", async () => {
    const r = await devApp.request("/api/files/largest?format=csv&minMb=0");
    expect(r.headers.get("content-type")).toMatch(/text\/csv/);
    const text = await r.text();
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toContain("item_key");
    expect(lines.length).toBeGreaterThan(1001); // more than one page
    const audit = await rt.meta.listAudit(5);
    expect(audit.some((a) => a.action === "export")).toBe(true);
  });

  it("serves MCP over Streamable HTTP with the caller's roles", async () => {
    const rpc = (body: object) => devApp.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    const list = await json(await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toContain("overview_get");
    expect(names).not.toContain("scans_request");
    const call = await json(await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "people_search", arguments: { q: "alex" } } }));
    expect(call.result.isError).toBeFalsy();
    expect(call.result.structuredContent.items.length).toBeGreaterThan(0);
  });

  it("validates real JWTs (signature, audience, roles)", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const tenant = "00000000-0000-0000-0000-000000000001";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("/discovery/v2.0/keys") ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } }) : realFetch(url as never)) as typeof fetch;
    try {
      const authApp = createApp({ service: rt.service, logger: silentLogger, authenticate: createAuthenticator({ tenantId: tenant, clientId: "portal-app", readerRole: "SODA.Reader", adminRole: "SODA.Admin" }) });
      const token = (roles: string[], aud = "portal-app") =>
        new SignJWT({ roles, oid: "user-1", name: "Test User" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const ok = await authApp.request("/api/me", { headers: { authorization: `Bearer ${await token(["SODA.Admin"])}` } });
      expect(await json(ok)).toMatchObject({ id: "user-1", roles: ["admin"] });
      const wrongAud = await authApp.request("/api/me", { headers: { authorization: `Bearer ${await token(["SODA.Admin"], "other")}` } });
      expect(wrongAud.status).toBe(401);
      const noRole = await authApp.request("/api/me", { headers: { authorization: `Bearer ${await token([])}` } });
      expect(noRole.status).toBe(403);

      // Entra's v1 tokens (requestedAccessTokenVersion null or 1) work too, but only from this tenant and for this app.
      const make = (iss: string, aud: string, exp: string | number = "5m") =>
        new SignJWT({ roles: ["SODA.Reader"], oid: "u", ver: "1.0" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(privateKey);
      const ask = async (t: string) => {
        const r = await authApp.request("/api/me", { headers: { authorization: `Bearer ${t}` } });
        return { status: r.status, body: JSON.stringify(await json(r)) };
      };
      expect((await ask(await make(`https://sts.windows.net/${tenant}/`, "api://portal-app"))).status).toBe(200);
      const other = await ask(await make("https://sts.windows.net/99999999-0000-0000-0000-000000000009/", "api://portal-app"));
      expect(other).toMatchObject({ status: 401, body: expect.stringContaining("ENTRA_TENANT_ID is") });
      expect(await ask(await make(`https://sts.windows.net/${tenant}/`, "https://graph.microsoft.com"))).toMatchObject({ status: 401, body: expect.stringContaining("ENTRA_PORTAL_CLIENT_ID is") });
      expect(await ask(await make(`https://sts.windows.net/${tenant}/`, "api://portal-app", 1_700_000_000))).toMatchObject({ status: 401, body: expect.stringContaining("expired at") });
      const forged = await make(`https://sts.windows.net/${tenant}/`, "api://portal-app");
      expect((await ask(forged.slice(0, -8) + "AAAAAAAA")).body).toContain("isn't signed with");
      expect((await ask("nonsense")).status).toBe(401);

      globalThis.fetch = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }); }) as typeof fetch;
      const offline = createApp({ service: rt.service, logger: silentLogger, authenticate: createAuthenticator({ tenantId: tenant, clientId: "portal-app", readerRole: "SODA.Reader", adminRole: "SODA.Admin" }) });
      const down = await offline.request("/api/me", { headers: { authorization: `Bearer ${await token(["SODA.Admin"])}` } });
      expect(down.status).toBe(503);
      expect(JSON.stringify(await json(down))).toContain("SELF_SIGNED_CERT_IN_CHAIN");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("MCP (stdio-equivalent, in memory)", () => {
  it("lists tools and calls one", async () => {
    const caller: Caller = { id: "mcp:test", displayName: "test", roles: new Set(["reader"]), via: "mcp" };
    const server = createMcpServer(rt.service, caller);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    expect(tools.find((t) => t.name === "sites_list")?.annotations?.readOnlyHint).toBe(true);
    const res = await client.callTool({ name: "sites_list", arguments: { limit: 2, sort: "files" } });
    expect((res.structuredContent as any).items.length).toBe(2);
    const bad = await client.callTool({ name: "sites_get", arguments: { siteKey: 999999 } });
    expect(bad.isError).toBe(true);
    await client.close();
  });
});
