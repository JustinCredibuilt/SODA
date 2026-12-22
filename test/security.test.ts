import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from "jose";
import { startServer } from "@soda/api";
import { loadConfig } from "@soda/runtime";
import { operations } from "@soda/service";

/** Tries to get in without a valid sign-in, over real HTTP so odd addresses aren't tidied up on the way. */
const TENANT = "11111111-2222-3333-4444-555555555555";
const PORTAL = "aaaaaaaa-2222-3333-4444-555555555555";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const realFetch = globalThis.fetch;
const saved = { ...process.env };
type Reply = { status: number; body: string };
type Send = (method: string, path: string, headers?: Record<string, string>, body?: string) => Promise<Reply>;
let entra: Send;
let easy: Send;
let token: (claims?: object, aud?: string, iss?: string) => Promise<string>;
let bad: string[];
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  for (const k of Object.keys(process.env)) if (/^(SODA_|ENTRA_|GRAPH_|TS_)/.test(k)) delete process.env[k];
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const stranger = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  globalThis.fetch = (async (u: string | URL | Request, i?: RequestInit) =>
    String(u).includes("/discovery/v2.0/keys") ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } }) : realFetch(u as never, i)) as typeof fetch;
  const build = (claims: object, aud = PORTAL, iss = ISSUER) => new SignJWT({ oid: "u1", name: "Pat", roles: ["SODA.Admin"], ...claims }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime("1h");
  token = (claims = {}, aud, iss) => build(claims, aud, iss).sign(privateKey);
  const claims = { roles: ["SODA.Admin"], oid: "x" };
  bad = [
    "", "null", "undefined", "a.b.c",
    await build({}).sign(stranger.privateKey), // right names, wrong signature
    new UnsecuredJWT(claims).setIssuer(ISSUER).setAudience(PORTAL).setExpirationTime("1h").encode(), // alg: none
    await new SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: "k" }).setIssuer(ISSUER).setAudience(PORTAL).setExpirationTime("1h").sign(new TextEncoder().encode(JSON.stringify(jwk))), // public key as password
    await token({}, "00000003-0000-0000-c000-000000000000"), // real tenant, another app
    await token({}, PORTAL, "https://login.microsoftonline.com/99999999-0000-0000-0000-000000000000/v2.0"), // another tenant
    await build({}).setExpirationTime(1_700_000_000).sign(privateKey), // expired
  ];

  const root = mkdtempSync(join(tmpdir(), "soda-sec-"));
  const pub = join(root, "public");
  for (const d of [pub, join(root, "public-secret")]) mkdirSync(d);
  writeFileSync(join(pub, "index.html"), "INDEX");
  for (const f of ["secret.txt", "public-secret/x.txt"]) writeFileSync(join(root, f), "LEAK");
  const start = async (name: string, authMethod: "entra" | "easy-auth"): Promise<Send> => {
    process.env.SODA_HOME = join(root, name);
    process.env.SODA_LOG_LEVEL = "error";
    const { server, close } = await startServer({ port: 0, tenantId: TENANT, portalClientId: PORTAL, staticDir: pub, authMethod });
    closers.push(close);
    const { port } = server.address() as { port: number };
    return (method, path, headers = {}, body = "") =>
      new Promise((resolve, reject) => {
        const r = request({ port, host: "127.0.0.1", method, path, headers }, (m) => {
          let b = "";
          m.on("data", (d) => (b += d)).on("end", () => resolve({ status: m.statusCode!, body: b }));
        });
        r.on("error", reject).end(body);
      });
  };
  entra = await start("entra", "entra");
  easy = await start("easy", "easy-auth");
});
afterAll(async () => {
  for (const c of closers) await c();
  globalThis.fetch = realFetch;
  process.env = saved;
});

const refused = [400, 401, 404];
const json = { "content-type": "application/json" };

describe.each([["entra"], ["easy-auth"]])("without a valid sign-in (%s)", (mode) => {
  const send: Send = (...a) => (mode === "entra" ? entra : easy)(...a);

  it("every operation refuses every method", async () => {
    for (const op of operations)
      for (const m of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const r = await send(m, `/api/${op.name.replace(".", "/")}`, json, /GET|HEAD/.test(m) ? "" : "{}");
        expect(refused, `${m} ${op.name}`).toContain(r.status);
      }
  });

  it("forged, foreign and expired tokens are refused, and so are headers that only claim an identity", async () => {
    const principal = Buffer.from(JSON.stringify({ claims: [{ typ: "roles", val: "SODA.Admin" }] })).toString("base64");
    const tries: Record<string, string>[] = [
      ...bad.map((t) => ({ authorization: `Bearer ${t}` })),
      ...bad.map((t) => ({ "x-ms-token-aad-id-token": t, "x-soda-ui": "1" })),
      { "x-ms-client-principal": principal, "x-ms-client-principal-id": "x", "x-ms-client-principal-name": "admin", "x-ms-client-principal-idp": "aad", "x-soda-ui": "1" },
      { "x-ms-token-aad-access-token": await token(), "x-soda-ui": "1" },
      { "tailscale-user-login": "admin@contoso.com" },
      { "x-original-url": "/healthz" },
      { "x-http-method-override": "GET" },
      { cookie: "AppServiceAuthSession=x" },
    ];
    for (const h of tries)
      for (const p of ["/api/me", "/api/ops", "/api/overview/get", "/mcp"])
        for (const m of ["GET", "POST"]) expect((await send(m, p, { ...json, ...h }, m === "POST" ? '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' : "")).status, `${m} ${p} ${Object.keys(h)}`).toBe(401);
  });

  it("odd addresses don't get around sign-in or out of the web folder", async () => {
    const paths = ["//api/overview/get", "/API/overview/get", "/api//overview/get", "/api/overview/get/", "/api/overview%2fget", "/%61pi/overview/get", "/x/../api/overview/get", "/api;/overview/get", "/api/overview/get%00", "/MCP", "/mcp/", "/%6dcp", "//mcp", "/healthz/../api/me", "/%", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/..%5csecret.txt", "/../public-secret/x.txt", "/..%2fpublic-secret%2fx.txt", "/....//secret.txt", "/soda.env", "/..%2f..%2f..%2f..%2fetc%2fpasswd"];
    for (const p of paths) {
      const r = await send("GET", p);
      expect(r.body === "INDEX" || refused.includes(r.status), `${p} → ${r.status} ${r.body.slice(0, 60)}`).toBe(true);
    }
  });
});

describe("Easy Auth", () => {
  const session = async (claims = {}) => ({ "x-ms-token-aad-id-token": await token(claims) });

  it("accepts the token Azure attaches, with the person's role", async () => {
    expect(JSON.parse((await easy("GET", "/api/me", await session())).body)).toEqual({ id: "u1", name: "Pat", roles: ["admin"] });
    expect((await easy("GET", "/api/me", await session({ roles: [] }))).status).toBe(403);
    const reader = { ...(await session({ roles: ["SODA.Reader"] })), "x-soda-ui": "1", ...json };
    expect((await easy("POST", "/api/scans/request", reader, "{}")).status).toBe(403);
    expect((await easy("GET", "/api/me", { authorization: `Bearer ${await token()}` })).status).toBe(200); // MCP clients and scripts
    expect(JSON.parse((await easy("GET", "/auth-config")).body).mode).toBe("easy-auth");
  });

  it("ignores that header unless Easy Auth is chosen", async () => {
    expect((await entra("GET", "/api/me", await session())).status).toBe(401);
  });

  it("refuses changes started by another site, which the browser would send with the cookie", async () => {
    const forged = { ...(await session()), "content-type": "text/plain", origin: "https://evil.example" };
    for (const p of ["/api/scans/request", "/api/settings/update", "/mcp"]) expect((await easy("POST", p, forged, "")).status, p).toBe(403);
    expect((await easy("POST", "/api/scans/request", { ...(await session()), ...json, "x-soda-ui": "1" }, "{}")).status).toBe(200);
  });

  it("rejects combinations that would leave it switched off", () => {
    process.env.SODA_AUTH_METHOD = "easy-auth";
    process.env.SODA_DEV_AUTH_ROLE = "admin";
    expect(() => loadConfig()).toThrow(/contradict/);
    delete process.env.SODA_DEV_AUTH_ROLE;
    process.env.SODA_TAILSCALE_HOSTNAME = "soda";
    expect(() => loadConfig()).toThrow(/can't be used with Tailscale/);
    delete process.env.SODA_TAILSCALE_HOSTNAME;
    process.env.SODA_AUTH_METHOD = "none";
    expect(() => loadConfig()).toThrow(/Invalid configuration/);
    delete process.env.SODA_AUTH_METHOD;
  });
});
