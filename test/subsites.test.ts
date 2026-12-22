import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, type Caller, type ScannerAuth } from "@soda/core";
import { createRuntime, type Runtime } from "@soda/runtime";
import { GraphTenantSource, runScan } from "@soda/scanner";

const who: Caller = { id: "t", displayName: "t", roles: new Set(["admin"]), via: "cli" };
const auth: ScannerAuth = { mode: "app", identity: "test", getToken: async () => "tok" };
const OLD = "2023-01-01T00:00:00Z";
const HOST = "https://c.sharepoint.com";
const TOP = "c.sharepoint.com,coll1,web1";
const IT = "c.sharepoint.com,coll1,web2";
const DEEP = "c.sharepoint.com,coll1,web3";
const OTHER = "c.sharepoint.com,coll2,web1";

/** One site collection reporting 1,000 GB: 10 GB at the top, 700 GB in IT, 200 GB in a subsite below IT, 90 GB in no file. */
function fakeGraph() {
  const state = { subsites: true, system: true, failSubsites: false, badSystem: false };
  const calls: string[] = [];
  const GB = 1e9;
  const drives: Record<string, { id: string; name: string; path: string; system?: boolean; size: number }[]> = {
    [TOP]: [
      { id: "dtop", name: "Documents", path: "/sites/Old/Shared%20Documents", size: 9 * GB },
      { id: "dassets", name: "Site Assets", path: "/sites/Old/SiteAssets", system: true, size: 1 * GB },
      { id: "dcat", name: "Master Page Gallery", path: "/sites/Old/_catalogs/masterpage", system: true, size: 5 },
    ],
    [IT]: [{ id: "dit", name: "Documents", path: "/sites/Old/IT/Shared%20Documents", size: 700 * GB }],
    [DEEP]: [{ id: "ddeep", name: "Documents", path: "/sites/Old/IT/Backups/Shared%20Documents", size: 200 * GB }],
    [OTHER]: [{ id: "doth", name: "Documents", path: "/sites/Other/Shared%20Documents", size: 5 * GB }],
  };
  const site = (id: string, path: string, displayName: string) => ({ id, webUrl: HOST + path, displayName, createdDateTime: OLD });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    const p = decodeURIComponent(u.pathname.replace("/v1.0", ""));
    calls.push(p + u.search);
    if (p === "/users" || p === "/groups") return json({ value: [] });
    if (p === "/sites/getAllSites") return json({ value: [site(TOP, "/sites/Old", "Old"), site(OTHER, "/sites/Other", "Other")] });
    const kids = /^\/sites\/([^/]+)\/sites$/.exec(p);
    if (kids) {
      if (state.failSubsites && kids[1] === TOP) return json({ error: { code: "accessDenied" } }, 403);
      if (!state.subsites) return json({ value: [] });
      return json({ value: kids[1] === TOP ? [site(IT, "/sites/Old/IT", "IT")] : kids[1] === IT ? [site(DEEP, "/sites/Old/IT/Backups", "Backups")] : [] });
    }
    const dr = /^\/sites\/([^/]+)\/drives$/.exec(p);
    if (dr) {
      const sys = u.searchParams.get("$select")!.includes("system");
      if (sys && state.badSystem) return json({ error: { code: "BadRequest" } }, 400);
      const used = dr[1] === OTHER ? 5 * GB : 1000 * GB; // every library reports the whole collection
      return json({ value: drives[dr[1]!]!.filter((d) => !d.system || (sys && state.system)).map((d) => ({ id: d.id, name: d.name, driveType: "documentLibrary", webUrl: HOST + d.path, quota: { used, total: 25e12 } })) });
    }
    const delta = /^\/drives\/(\w+)\/root\/delta$/.exec(p);
    if (delta) {
      const link = `https://graph.microsoft.com/v1.0/drives/${delta[1]}/root/delta?token=t`;
      if (u.searchParams.get("token")) return json({ value: [], "@odata.deltaLink": link });
      const d = Object.values(drives).flat().find((x) => x.id === delta[1])!;
      return json({ value: [{ id: `${d.id}r`, name: "root", root: {}, folder: {}, createdDateTime: OLD }, { id: `${d.id}f`, name: `${d.id}.bak`, size: d.size, file: {}, parentReference: { id: `${d.id}r` }, createdDateTime: OLD, lastModifiedDateTime: OLD }], "@odata.deltaLink": link });
    }
    return json({ error: { code: "notFound" } }, 404);
  }) as typeof fetch;
  return { state, calls, fetchImpl };
}

describe("subsites and built-in libraries", () => {
  let rt: Runtime;
  const g = fakeGraph();
  let n = 0;
  const scan = async () => {
    const scanId = `2026122${n}T090000Z-sub00${n++}`;
    const s = await runScan({ scanId, depth: ["structure", "content"], mode: "incremental", scope: { kind: "all" }, trigger: "t", requestedBy: "t", source: new GraphTenantSource({ auth, logger: silentLogger, tenantName: "c", fetchImpl: g.fetchImpl }), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger });
    expect(s.error).toBeUndefined();
    return s;
  };
  const call = (name: string, input: unknown = {}) => rt.service.invoke(name, input, who) as Promise<any>;
  const titles = async () => (await call("sites.list", { sort: "title" })).items.map((s: any) => s.title);

  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "soda-sub-"));
    rt = createRuntime({ component: "test", logger: silentLogger, config: { home, sqliteFile: join(home, "meta.db"), fsRoot: join(home, "lake"), queueDir: join(home, "queue"), cacheDir: join(home, "cache"), tempDir: join(home, "work"), metaStore: "sqlite", blobStore: "fs", scanLauncher: "local", snapshotPollSeconds: 0 } });
  });
  afterAll(async () => rt?.close());

  it("a scan that never saw them (an older SODA) reports the whole gap as not in files", async () => {
    g.state.subsites = g.state.system = false;
    await scan();
    expect(await titles()).toEqual(["Old", "Other"]);
    expect((await call("sites.list", { sort: "hidden" })).items[0]).toMatchObject({ title: "Old", hidden_bytes: 991e9 });
  });

  it("finds them at any depth, without a full scan and without counting their storage twice", async () => {
    const before = await call("overview.get");
    g.state.subsites = g.state.system = true;
    await scan();
    expect(await titles()).toEqual(["Old", "Old › IT", "Old › IT › Backups", "Other"]);
    const o = await call("overview.get");
    expect(o).toMatchObject({ sites: 2, subsites: 2, storage_used: 1005e9, file_bytes: 915e9, ownerless_sites: before.ownerless_sites });
    expect(before.storage_used).toBe(o.storage_used);
    expect(o.topSites.map((s: any) => s.title)).toEqual(["Old", "Other"]);
    const t = (await call("reports.trend")).items;
    expect(t.map((x: any) => [x.storage_used, x.sites])).toEqual([[1005e9, 2], [1005e9, 2]]);
    expect((await call("sites.growth")).items.map((x: any) => [x.title, x.delta_bytes])).toEqual(expect.arrayContaining([["Old", 0], ["Other", 0]]));
  });

  it("ties the parent and its subsites together", async () => {
    const items = (await call("sites.list", { sort: "hidden" })).items;
    const by = Object.fromEntries(items.map((s: any) => [s.title, s]));
    expect(by.Old).toMatchObject({ storage_used: 1000e9, hidden_bytes: 90e9 });
    expect(by["Old › IT"]).toMatchObject({ kind: "subsite", storage_used: 700e9, hidden_bytes: 0 });
    const old = await call("sites.get", { siteKey: by.Old.site_key });
    expect(old.libraries.map((l: any) => l.name)).toEqual(["Documents", "Site Assets"]); // galleries under _catalogs stay out
    expect(old.subsites.map((s: any) => s.title)).toEqual(["Old › IT", "Old › IT › Backups"]);
    expect(old.parent).toBeNull();
    const it_ = await call("sites.get", { siteKey: by["Old › IT"].site_key });
    expect(it_.parent.title).toBe("Old");
    expect(it_.subsites.map((s: any) => s.title)).toEqual(["Old › IT › Backups"]);
    expect((await call("sites.get", { siteKey: by.Other.site_key })).subsites).toEqual([]);
    expect(it_.trend[0].storage_used).toBe(700e9);
  });

  it("the change log treats them as read for the first time, not as new", async () => {
    const scanId = "20261221T090000Z-sub001";
    expect((await call("scans.changes", { scanId, nested: true })).items).toEqual([]);
    expect(await call("scans.diff", { scanId })).toMatchObject({ baselineSites: 2, baselineLibraries: 1 });
  });

  it("keeps known subsites when they can't be listed, and drops them when they're really gone", async () => {
    g.state.failSubsites = true;
    await scan();
    expect((await call("overview.get")).file_bytes).toBe(915e9);
    expect((await titles()).length).toBe(4);
    g.state.failSubsites = false;
    g.state.subsites = false;
    await scan();
    expect(await titles()).toEqual(["Old", "Other"]);
    expect((await call("scans.changes", { scanId: "20261223T090000Z-sub003" })).items.map((r: any) => [r.category, r.action, r.name])).toEqual([["site", "deleted", "Old › IT"], ["site", "deleted", "Old › IT › Backups"]]);
  });

  it("still reads libraries if Graph rejects the request for built-in ones", async () => {
    g.state.badSystem = true;
    const s = await scan();
    expect(s.stats).toMatchObject({ errors: 0, drives: 2 });
  });
});
