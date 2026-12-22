import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SodaError, silentLogger, type ScannerAuth } from "@soda/core";
import { FsBlobStore, SqliteMetaStore } from "@soda/adapters";
import { GraphClient, guardReadOnly } from "@soda/graph";
import { GraphTenantSource, runScan } from "@soda/scanner";

const auth: ScannerAuth = { mode: "app", identity: "test", getToken: async () => "tok" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A tiny fake of the Graph endpoints the source uses. */
function fakeGraph(opts: { throttleFirst?: boolean; expireDelta?: boolean } = {}) {
  const calls: string[] = [];
  let throttled = false;
  let gen = 1;
  const items = (g: number) => [
    { id: "root", name: "root", root: {}, folder: {} },
    { id: "f1", name: "Projects", folder: {}, parentReference: { id: "root" }, createdBy: { user: { id: "u1", displayName: "Ann" } } },
    { id: "a", name: "Budget.xlsx", size: 1000, file: { hashes: { quickXorHash: "h1" } }, parentReference: { id: "f1" }, lastModifiedDateTime: "2020-01-01T00:00:00Z", createdBy: { user: { id: "u1" } } },
    { id: "b", name: "Plan.docx", size: g === 1 ? 2000 : 2500, file: {}, parentReference: { id: "f1" }, lastModifiedDateTime: "2026-12-01T00:00:00Z" },
  ];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (opts.throttleFirst && !throttled) {
      throttled = true;
      return new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });
    }
    const u = new URL(url);
    // Real Graph returns 400 for SharePoint-style OData Accept values.
    const accept = new Headers(init?.headers).get("accept") ?? "";
    if (u.host === "graph.microsoft.com" && /odata=/.test(accept)) {
      return new Response(JSON.stringify({ error: { code: "BadRequest", message: "A supported MIME type could not be found" } }), { status: 400 });
    }
    const p = u.pathname.replace("/v1.0", "");
    if (p === "/users") return json({ value: [{ id: "u1", displayName: "Ann", userPrincipalName: "ann@contoso.com", accountEnabled: true, signInActivity: { lastSignInDateTime: "2026-12-01T00:00:00Z" } }, { id: "g1", displayName: "Guest", userPrincipalName: "x_y.com#EXT#@contoso.com", userType: "Guest" }] });
    if (p === "/groups" && u.searchParams.get("$select")?.includes("displayName")) return json({ value: [{ id: "grp1", displayName: "Team A", groupTypes: ["Unified"], resourceProvisioningOptions: ["Team"] }] });
    if (p === "/groups") return json({ value: [{ id: "grp1", groupTypes: ["Unified"], resourceProvisioningOptions: ["Team"] }] });
    if (p === "/$batch") return json({ responses: [{ id: "0", status: 200, body: { id: "site1" } }] });
    if (p === "/groups/grp1/members") return json({ value: [{ id: "u1" }, { id: "g1" }] });
    if (p === "/groups/grp1/owners") return json({ value: [{ id: "u1" }] });
    if (p === "/sites/getAllSites" && u.searchParams.get("page") === "2") return json({ value: [] });
    if (p === "/sites/getAllSites") return json({ value: [{ id: "site1", webUrl: "https://contoso.sharepoint.com/sites/TeamA", displayName: "Team A" }, { id: "site2", webUrl: "https://contoso.sharepoint.com/sites/Secret", displayName: "Secret" }, { id: "site3", webUrl: "https://contoso-my.sharepoint.com/personal/gone_contoso_com", displayName: "Gone User" }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/sites/getAllSites?page=2" });
    if (p === "/sites/site1/drives") return json({ value: [{ id: "d1", name: "Documents", driveType: "documentLibrary", webUrl: "https://contoso.sharepoint.com/sites/TeamA/Shared%20Documents", quota: { used: 5000, total: 1e12 } }] });
    if (p === "/sites/site2/drives") return json({ error: { code: "accessDenied" } }, 403);
    if (p === "/sites/site3/drives") return json({ error: { code: "notAllowed", innerError: { code: "resourceLocked" } } }, 423);
    if (p === "/drives/d1/root/delta") {
      if (u.searchParams.get("token") && opts.expireDelta) return json({ error: { code: "resyncRequired" } }, 410);
      if (u.searchParams.get("token") === "t1") {
        gen = 2;
        return json({ value: [items(2)[3], { id: "a", deleted: {}, parentReference: { id: "f1" } }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/d1/root/delta?token=t2" });
      }
      if (u.searchParams.get("page") === "2") return json({ value: items(gen).slice(2), "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/d1/root/delta?token=t1" });
      return json({ value: items(gen).slice(0, 2), "@odata.nextLink": "https://graph.microsoft.com/v1.0/drives/d1/root/delta?page=2" });
    }
    return json({ error: { code: "notFound", url } }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Graph client", () => {
  it("is read-only", () => {
    expect(() => guardReadOnly("DELETE", "https://graph.microsoft.com/v1.0/sites/x", undefined)).toThrow(SodaError);
    expect(() => guardReadOnly("POST", "https://graph.microsoft.com/v1.0/sites/x", {})).toThrow(SodaError);
    expect(() => guardReadOnly("POST", "https://graph.microsoft.com/v1.0/$batch", { requests: [{ method: "PATCH" }] })).toThrow(SodaError);
    expect(() => guardReadOnly("POST", "https://graph.microsoft.com/v1.0/$batch", { requests: [{ method: "GET" }] })).not.toThrow();
  });

  it("retries after 429 and counts throttling", async () => {
    const g = fakeGraph({ throttleFirst: true });
    const c = new GraphClient({ auth, logger: silentLogger, fetchImpl: g.fetchImpl });
    const r = await c.get<{ value: unknown[] }>("/users");
    expect(r.value.length).toBe(2);
    expect(c.counters().apiCalls).toBe(2);
  });
});

describe("Graph source through the scan engine", () => {
  it("full scan, then delta, then expired delta falls back to full", async () => {
    const root = mkdtempSync(join(tmpdir(), "soda-graph-"));
    const meta = new SqliteMetaStore(join(root, "meta.db"));
    const blobs = new FsBlobStore(join(root, "lake"));
    const g = fakeGraph();
    const source = new GraphTenantSource({ auth, logger: silentLogger, tenantName: "contoso", fetchImpl: g.fetchImpl });
    const base = { meta, blobs, workDir: join(root, "work"), logger: silentLogger, depth: ["structure" as const, "content" as const], mode: "incremental" as const, scope: { kind: "all" as const }, trigger: "test", requestedBy: "t", source };
    const s1 = await runScan({ ...base, scanId: "20261214T090000Z-gr0001" });
    expect(s1.error).toBeUndefined();
    expect(s1.stats).toMatchObject({ sites: 3, drives: 1, files: 2, folders: 1, fileBytes: 3000, sitesAccessDenied: 1, sitesLocked: 1, errors: 0 });
    expect(g.calls.some((c) => c.includes("signInActivity"))).toBe(true);
    expect(g.calls.every((c) => c.startsWith("GET") || c.includes("$batch"))).toBe(true);

    const s2 = await runScan({ ...base, scanId: "20261215T090000Z-gr0002" });
    expect(s2.stats).toMatchObject({ files: 1, fileBytes: 2500 }); // a deleted, b grew
    expect(g.calls.filter((c) => c.includes("token=t1")).length).toBe(1);

    const g3 = fakeGraph({ expireDelta: true });
    const s3 = await runScan({ ...base, source: new GraphTenantSource({ auth, logger: silentLogger, tenantName: "contoso", fetchImpl: g3.fetchImpl }), scanId: "20261216T090000Z-gr0003" });
    expect(s3.status).toBe("completed");
    expect(s3.stats).toMatchObject({ files: 2 }); // full resync from the fake's current state
    expect(g3.calls.filter((c) => c.includes("token=")).length).toBe(1); // tried the stored delta link once…
    expect(g3.calls.some((c) => /root\/delta\?\$select/.test(c))).toBe(true); // …then restarted from scratch
  });
});
