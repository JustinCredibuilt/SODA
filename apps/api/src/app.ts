import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { stream } from "hono/streaming";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SodaError, hasRole, httpStatusFor, type Caller, type Logger } from "@soda/core";
import type { SodaService } from "@soda/service";
import { createMcpServer, inputJsonSchema } from "@soda/mcp";
import type { Authenticate } from "./auth.ts";

type Env = { Variables: { caller: Caller } };

export interface AppOptions {
  service: SodaService;
  authenticate: Authenticate;
  logger: Logger;
  staticDir?: string;
  /** Audio file served (without auth) at /startup-sound. */
  startupSoundFile?: string;
  /** What the web UI needs to sign in. Public: contains no secrets. */
  publicAuth?: { mode: "dev" | "entra" | "easy-auth"; tenantId?: string; clientId?: string };
  /** Sign-in is off: only answer browsers on this computer, so other web pages and hosts can't use the open API. */
  localOnly?: boolean;
  /** SODA is served through Tailscale: anything arriving another way gets only the health checks. */
  tailnetOnly?: boolean;
  /** Max rows in one CSV export (Excel's sheet limit by default). */
  maxExportRows?: number;
}

/**
 * HTTP front door. Every operation is reachable as
 *   GET  /api/<group>/<verb>?param=…   (read operations)
 *   POST /api/<group>/<verb>  {json}   (any operation)
 * plus /api/ops (catalogue), /mcp (MCP over Streamable HTTP), /healthz, /readyz and the SPA.
 */
export function createApp(o: AppOptions): Hono<Env> {
  const app = new Hono<Env>();
  const { service } = o;

  const entra = "https://login.microsoftonline.com";
  const headers = (frameAncestors: string) =>
    secureHeaders({
      // Keeps the link between SODA and its sign-in popup, so the popup can close itself.
      crossOriginOpenerPolicy: "same-origin-allow-popups",
      // Easy Auth rejects signed-in POSTs without a Referer (empty 403). Other sites still get none.
      referrerPolicy: "same-origin",
      contentSecurityPolicy: { defaultSrc: ["'self'"], connectSrc: ["'self'", entra], frameSrc: ["'self'", entra], imgSrc: ["'self'", "data:"], mediaSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: [frameAncestors] },
    });
  const pageHeaders = headers("'none'");
  const redirectHeaders = headers("'self'"); // MSAL renews sign-ins by loading blank.html in a hidden frame
  app.use("*", (c, next) => (c.req.path === "/blank.html" ? redirectHeaders : pageHeaders)(c, next));
  if (o.tailnetOnly)
    app.use("*", async (c, next) => {
      // `tailscale serve` connects from inside the container. The host's health checks come from outside.
      const from = getConnInfo(c).remote.address ?? "";
      if (!/^(::ffff:)?127\.|^::1$/.test(from) && c.req.path !== "/healthz" && c.req.path !== "/readyz") return c.body(null, 404);
      await next();
    });
  if (o.localOnly)
    app.use("*", async (c, next) => {
      // Blocks DNS rebinding (another site's name pointing here) and cross-site form posts.
      const host = c.req.header("host") ?? new URL(c.req.url).host;
      const origin = c.req.header("origin");
      if (!isLocalHost(host) || (origin && origin !== "null" && new URL(origin).host !== host) || origin === "null") throw SodaError.forbidden("Sign-in is off, so SODA only answers on this computer (http://localhost)");
      await next();
    });
  app.use("/api/*", bodyLimit({ maxSize: 256 * 1024 }));
  app.use("/mcp", bodyLimit({ maxSize: 256 * 1024 }));

  app.onError((err, c) => {
    if (err instanceof SodaError) {
      if (err.code === "INTERNAL") o.logger.error("request failed", { path: c.req.path, err });
      return c.json({ error: { code: err.code, message: err.message } }, httpStatusFor[err.code] as 400);
    }
    o.logger.error("unhandled", { path: c.req.path, err });
    return c.json({ error: { code: "INTERNAL", message: "Something went wrong" } }, 500);
  });

  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    try {
      const m = await service.deps.snapshots.ensure();
      return c.json({ ready: true, scanId: m.scanId });
    } catch (e) {
      // No scan published yet is still "ready" (the UI shows an empty state).
      if (e instanceof SodaError && e.code === "UNAVAILABLE" && /No scan/.test(e.message)) return c.json({ ready: true, scanId: null });
      return c.json({ ready: false }, 503);
    }
  });

  // ---- public bits the web UI needs before sign-in ----
  const soundType = o.startupSoundFile ? (mime[extname(o.startupSoundFile).toLowerCase()] ?? "application/octet-stream") : null;
  app.get("/auth-config", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ ...(o.publicAuth ?? { mode: "entra" }), startupSound: !!(o.startupSoundFile && soundType?.startsWith("audio/") && existsSync(o.startupSoundFile)) });
  });
  app.get("/startup-sound", async (c) => {
    if (!o.startupSoundFile || !soundType?.startsWith("audio/") || !existsSync(o.startupSoundFile)) return c.body(null, 404);
    c.header("Content-Type", soundType);
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(await readFile(o.startupSoundFile));
  });

  // ---- auth for /api and /mcp ----
  const auth = async (c: Context<Env>, next: () => Promise<void>) => {
    c.set("caller", await o.authenticate({
      authorization: c.req.header("authorization"),
      easyAuthToken: c.req.header("x-ms-token-aad-id-token"),
      unsafe: c.req.method !== "GET" && c.req.method !== "HEAD",
      fromUi: c.req.header("x-soda-ui") === "1",
    }));
    await next();
  };
  app.use("/api/*", auth);
  app.use("/mcp", auth);

  app.get("/api/me", (c) => {
    const k = c.get("caller");
    return c.json({ id: k.id, name: k.displayName, roles: [...k.roles] });
  });

  app.get("/api/ops", (c) => {
    const caller = c.get("caller");
    return c.json(
      service
        .list()
        .filter((op) => hasRole(caller, op.role))
        .map((op) => ({ name: op.name, summary: op.summary, description: op.description, role: op.role, kind: op.kind, columns: op.columns, path: `/api/${op.name.replace(".", "/")}`, method: op.kind === "read" ? "GET" : "POST", input: inputJsonSchema(op) })),
    );
  });

  const run = async (c: Context<Env>, input: Record<string, unknown>) => {
    const name = `${c.req.param("group")}.${c.req.param("verb")}`;
    const caller = c.get("caller");
    const format = input.format;
    delete input.format;
    if (format === "csv") return exportCsv(c, name, input, caller);
    return c.json((await service.invoke(name, input, caller)) as object);
  };

  app.get("/api/:group/:verb", async (c) => {
    const op = service.get(`${c.req.param("group")}.${c.req.param("verb")}`);
    if (op && op.kind !== "read") throw new SodaError("VALIDATION", `${op.name} changes data; use POST`);
    return run(c, queryToInput(c.req.queries()));
  });

  app.post("/api/:group/:verb", async (c) => {
    const ct = c.req.header("content-type") ?? "";
    const body = ct.includes("application/json") ? await c.req.json().catch(() => {
      throw new SodaError("VALIDATION", "Body must be JSON");
    }) : {};
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new SodaError("VALIDATION", "Body must be a JSON object");
    return run(c, { ...(body as Record<string, unknown>) });
  });

  // ---- CSV export: follows cursors server-side ----
  const exportCsv = async (c: Context<Env>, name: string, input: Record<string, unknown>, caller: Caller) => {
    const op = service.get(name);
    if (!op || op.kind !== "read") throw new SodaError("VALIDATION", "Only read operations can be exported");
    const max = o.maxExportRows ?? 1_048_575;
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="soda-${name.replace(".", "-")}.csv"`);
    let rows = 0;
    const first = (await service.invoke(name, { ...input, limit: 1000 }, caller)) as { items?: Record<string, unknown>[]; nextCursor?: string | null };
    if (!Array.isArray(first.items)) throw new SodaError("VALIDATION", `${name} doesn't return rows`);
    const cols = op.columns?.length ? op.columns : Object.keys(first.items[0] ?? {});
    return stream(c, async (s) => {
      await s.write("﻿" + cols.map(csvCell).join(",") + "\r\n");
      let page: typeof first | null = first;
      while (page && rows < max) {
        for (const r of page.items ?? []) {
          if (rows >= max) break;
          await s.write(cols.map((k) => csvCell(r[k])).join(",") + "\r\n");
          rows++;
        }
        page = page.nextCursor && rows < max ? ((await service.invoke(name, { ...input, limit: 1000, cursor: page.nextCursor }, caller)) as typeof first) : null;
      }
      await service.auditExport(caller, name, input, rows);
    });
  };

  // ---- MCP over Streamable HTTP (stateless; same auth and roles as /api) ----
  app.all("/mcp", async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = createMcpServer(service, c.get("caller"));
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });

  // ---- SPA ----
  if (o.staticDir && existsSync(o.staticDir)) {
    const root = normalize(o.staticDir);
    app.get("*", async (c) => {
      const rel = normalize(safeDecode(new URL(c.req.url).pathname)).replace(/^([/\\])+/, "");
      let file = join(root, rel);
      if (!file.startsWith(root) || !existsSync(file) || rel === "") file = join(root, "index.html");
      const body = await readFile(file);
      const ext = extname(file);
      c.header("Content-Type", mime[ext] ?? "application/octet-stream");
      c.header("Cache-Control", /\/assets\//.test(file) ? "public, max-age=31536000, immutable" : "no-cache");
      return c.body(body);
    });
  }
  return app;
}

function safeDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return "/"; // malformed address: show the start page
  }
}

/** ?a=1&b=x&b=y → { a: "1", b: ["x","y"] }; zod coerces types per operation. */
function queryToInput(q: Record<string, string[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(q)) out[k] = v.length === 1 ? v[0] : v;
  return out;
}

const isLocalHost = (host: string) => /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?$/i.test(host);

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
};
