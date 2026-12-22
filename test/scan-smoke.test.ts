import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { silentLogger, snapshotManifestSchema, type ScanDepth } from "@soda/core";
import { GraphClient } from "@soda/graph";
import { FsBlobStore, SqliteMetaStore, DuckDbQueryStore } from "@soda/adapters";
import { SyntheticTenantSource, runScan } from "@soda/scanner";

describe("scan engine (synthetic tenant)", () => {
  const root = mkdtempSync(join(tmpdir(), "soda-"));
  const meta = new SqliteMetaStore(join(root, "meta.db"));
  const blobs = new FsBlobStore(join(root, "lake"));
  const base = { meta, blobs, workDir: join(root, "work"), logger: silentLogger, mode: "incremental" as const, scope: { kind: "all" as const }, trigger: "test", requestedBy: "test", asOf: new Date("2026-12-14T09:00:00Z") };

  it("full scan then incremental scan", async () => {
    const s1 = await runScan({ ...base, scanId: "20261214T090000Z-aaaaaa", depth: ["structure", "content", "permissions"], source: new SyntheticTenantSource({ items: 20_000, generation: 1 }) });
    expect(s1.error).toBeUndefined();
    expect(s1.status).toBe("completed");
    expect(s1.stats!.items).toBeGreaterThan(19_000);

    const s2 = await runScan({ ...base, scanId: "20261215T090000Z-bbbbbb", depth: ["structure", "content"], source: new SyntheticTenantSource({ items: 20_000, generation: 2 }) });
    expect(s2.error).toBeUndefined();
    expect(s2.status).toBe("completed");

    // Incremental result must equal a full rebuild of generation 2
    const full = new FsBlobStore(join(root, "lake-full"));
    const meta2 = new SqliteMetaStore(join(root, "meta2.db"));
    const s3 = await runScan({ ...base, meta: meta2, blobs: full, scanId: "20261215T090000Z-cccccc", depth: ["structure", "content"], source: new SyntheticTenantSource({ items: 20_000, generation: 2 }) });
    expect(s3.status).toBe("completed");
    expect(s2.stats!.items).toBe(s3.stats!.items);
    expect(s2.stats!.fileBytes).toBe(s3.stats!.fileBytes);

    const manifest = snapshotManifestSchema.parse(JSON.parse((await blobs.getText("scans/20261215T090000Z-bbbbbb/manifest.json"))!));
    const q = new DuckDbQueryStore();
    await q.open(join(root, "lake", "scans", manifest.scanId), manifest);
    const [row] = await q.all<{ n: number; orphans: number; roots: number; drives: number }>(
      `SELECT count(*) n, count(*) FILTER (WHERE parent_key IS NULL) roots, (SELECT count(*) FROM drive) drives,
              count(*) FILTER (WHERE parent_key IS NOT NULL AND parent_key NOT IN (SELECT item_key FROM item)) orphans FROM item`,
    );
    expect(row!.orphans).toBe(0);
    expect(row!.roots).toBe(row!.drives);
    // permissions carried forward from scan 1
    const [p] = await q.all<{ g: number; l: number }>(`SELECT (SELECT count(*) FROM perm_grant) g, (SELECT count(*) FROM sharing_link) l`);
    expect(p!.g).toBeGreaterThan(0);
    expect(p!.l).toBeGreaterThan(0);
    // folder totals equal sum of files
    const [t] = await q.all<{ ok: boolean }>(`SELECT (SELECT sum(total_bytes) FROM item WHERE parent_key IS NULL) = (SELECT sum(size) FROM item WHERE NOT is_folder) ok`);
    expect(t!.ok).toBe(true);
    await q.close();
  });
});

describe("permissions carry-forward", () => {
  const root = mkdtempSync(join(tmpdir(), "soda-perm-"));
  const meta = new SqliteMetaStore(join(root, "meta.db"));
  const blobs = new FsBlobStore(join(root, "lake"));
  const base = { meta, blobs, workDir: join(root, "work"), logger: silentLogger, mode: "incremental" as const, scope: { kind: "all" as const }, trigger: "test", requestedBy: "test", asOf: new Date("2026-12-14T09:00:00Z") };

  /** Per-site permission summary: grants by role, links by scope, sp-group members. */
  const summary = async (scanId: string) => {
    const manifest = snapshotManifestSchema.parse(JSON.parse((await blobs.getText(`scans/${scanId}/manifest.json`))!));
    const q = new DuckDbQueryStore();
    await q.open(join(root, "lake", "scans", scanId), manifest);
    const rows = await q.all<{ url: string; grants: number; links: number; spgrants: number; members: number }>(`
      SELECT st.url,
        (SELECT count(*) FROM perm_grant g JOIN securable s USING (securable_key) WHERE s.site_key = st.site_key) grants,
        (SELECT count(*) FROM sharing_link l JOIN securable s USING (securable_key) WHERE s.site_key = st.site_key) links,
        (SELECT count(*) FROM perm_grant g JOIN securable s USING (securable_key) JOIN principal p USING (principal_key) WHERE s.site_key = st.site_key AND p.kind = 'sp_group') spgrants,
        (SELECT count(*) FROM membership m JOIN principal g ON g.principal_key = m.group_key WHERE g.site_key = st.site_key) members
      FROM site st ORDER BY st.url`);
    await q.close?.();
    return new Map(rows.map((r) => [r.url, r]));
  };

  it("keeps a site's previous permissions when reading them fails, and all of them on a content-only scan", async () => {
    await runScan({ ...base, scanId: "20261214T090000Z-perm01", depth: ["structure", "content", "permissions"], source: new SyntheticTenantSource({ items: 8_000 }) });
    const before = await summary("20261214T090000Z-perm01");
    const victim = [...before.values()].find((r) => r.spgrants > 0 && r.links > 0) ?? [...before.values()].find((r) => r.spgrants > 0)!;
    expect(victim.spgrants).toBeGreaterThan(0);

    // Scan 2: permissions for one site fail. That site keeps scan 1's data; others are re-read.
    const src = new SyntheticTenantSource({ items: 8_000 });
    const orig = src.permissions.bind(src);
    src.permissions = async (site, drives) => {
      if (site.url === victim.url) throw new Error("simulated SharePoint failure");
      return orig(site, drives);
    };
    const s2 = await runScan({ ...base, scanId: "20261215T090000Z-perm02", depth: ["structure", "content", "permissions"], source: src });
    expect(s2.status).toBe("completed");
    expect(s2.stats!.errors).toBe(1);
    const after = await summary("20261215T090000Z-perm02");
    expect(after.get(victim.url)).toEqual(victim);
    expect([...after.values()].reduce((a, r) => a + r.grants, 0)).toBe([...before.values()].reduce((a, r) => a + r.grants, 0));

    // Scan 3: content only. Every site's permissions (SharePoint groups and their members included) carry over.
    await runScan({ ...base, scanId: "20261216T090000Z-perm03", depth: ["structure", "content"], source: new SyntheticTenantSource({ items: 8_000 }) });
    const carried = await summary("20261216T090000Z-perm03");
    for (const [url, r] of before) expect(carried.get(url), url).toEqual(r);
  });
});

describe("scan counters", () => {
  it("count per scan when one source runs several scans (the worker reuses it)", async () => {
    const root = mkdtempSync(join(tmpdir(), "soda-counters-"));
    const base = { meta: new SqliteMetaStore(join(root, "meta.db")), blobs: new FsBlobStore(join(root, "lake")), workDir: join(root, "work"), logger: silentLogger, depth: ["structure", "content"] as ScanDepth[], mode: "full" as const, scope: { kind: "all" as const }, trigger: "test", requestedBy: "test" };
    const source = new SyntheticTenantSource({ items: 2_000 });
    const a = await runScan({ ...base, scanId: "20261214T090000Z-cnt001", source });
    const b = await runScan({ ...base, scanId: "20261215T090000Z-cnt002", source });
    expect(a.stats!.apiCalls).toBeGreaterThan(0);
    expect(b.stats!.apiCalls).toBe(a.stats!.apiCalls);
  });
});

describe("throttle time", () => {
  it("counts overlapping waits once", async () => {
    let n = 0;
    const fetchImpl = (async () => (n++ < 3 ? new Response("{}", { status: 429, headers: { "Retry-After": "1" } }) : new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "content-type": "application/json" } }))) as typeof fetch;
    const g = new GraphClient({ auth: { mode: "app", identity: "t", getToken: async () => "t" }, logger: silentLogger, fetchImpl });
    await Promise.all([g.get("/a"), g.get("/b"), g.get("/c")]);
    const t = g.counters().throttledSeconds;
    expect(t).toBeGreaterThanOrEqual(1);
    expect(t).toBeLessThan(2); // three 1-second waits side by side = about 1 second, not 3
  });
});
