import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { silentLogger, snapshotPaths } from "@soda/core";
import { FsBlobStore, SqliteMetaStore } from "@soda/adapters";
import { createRuntime } from "@soda/runtime";
import { SyntheticTenantSource, WorkDb, listSnapshots, runScan, useSnapshot } from "@soda/scanner";

/** The synthetic tenant pretending to be a real one (app-only sign-in). */
function realish(generation: number) {
  const s = new SyntheticTenantSource({ items: 3_000, generation });
  (s as { describe: () => { authMode: string; identity: string; tenant: string } }).describe = () => ({ authMode: "app", identity: "app:test (certificate)", tenant: "contoso" });
  return s;
}

function store() {
  const root = mkdtempSync(join(tmpdir(), "soda-guard-"));
  const meta = new SqliteMetaStore(join(root, "meta.db"));
  const blobs = new FsBlobStore(join(root, "lake"));
  const base = { meta, blobs, workDir: join(root, "work"), logger: silentLogger, depth: ["structure" as const, "content" as const], mode: "incremental" as const, scope: { kind: "all" as const }, trigger: "test", requestedBy: "t" };
  const trendScans = async () => {
    const f = join(root, "t.parquet");
    await blobs.getToFile(snapshotPaths.trends, f);
    const db = await WorkDb.open(join(root, "q"));
    try {
      return (await db.rows<{ scan_id: string }>(`SELECT DISTINCT scan_id FROM read_parquet('${f}') ORDER BY 1`)).map((r) => r.scan_id);
    } finally {
      db.close();
    }
  };
  return { root, meta, blobs, base, trendScans };
}

describe("demo data never mixes with a real tenant", () => {
  it("doesn't fall back to demo data when no tenant is configured", () => {
    const saved = { ...process.env };
    try {
      for (const k of ["SODA_SOURCE", "GRAPH_CLIENT_ID"]) delete process.env[k];
      process.env.SODA_HOME = mkdtempSync(join(tmpdir(), "soda-cfg-"));
      const r = createRuntime({ component: "test" });
      expect(() => r.source()).toThrow(/No Microsoft 365 tenant is configured/);
      process.env.SODA_SOURCE = "synthetic";
      expect(createRuntime({ component: "test" }).source().describe().authMode).toBe("synthetic");
    } finally {
      process.env = saved;
    }
  });

  it("refuses demo data on top of a real snapshot, and `snapshot use` recovers from a bad scan", async () => {
    const { meta, blobs, base, trendScans, root } = store();
    const real1 = await runScan({ ...base, scanId: "20261217T090000Z-real01", source: realish(1) });
    expect(real1.status).toBe("completed");

    const demo = await runScan({ ...base, scanId: "20261217T100000Z-demo01", source: new SyntheticTenantSource({ items: 1_000 }) });
    expect(demo.status).toBe("failed");
    expect(demo.error).toMatch(/real tenant.*Refusing to replace it with demo data/);
    expect((await meta.getState("current_scan_id"))?.value).toBe("20261217T090000Z-real01");

    // A later scan the user wants to undo (e.g. made by mistake before this guard existed).
    await runScan({ ...base, scanId: "20261217T110000Z-real02", source: realish(2) });
    expect(await trendScans()).toEqual(["20261217T090000Z-real01", "20261217T110000Z-real02"]);
    const list = await listSnapshots(blobs, meta);
    expect(list.map((s) => [s.scanId, s.current])).toEqual([["20261217T110000Z-real02", true], ["20261217T090000Z-real01", false]]);

    const r = await useSnapshot({ blobs, meta, workDir: join(root, "work"), scanId: "20261217T090000Z-real01", discardNewer: true });
    expect(r.discarded).toEqual(["20261217T110000Z-real02"]);
    expect((await meta.getState("current_scan_id"))?.value).toBe("20261217T090000Z-real01");
    expect(await blobs.getText("scans/20261217T110000Z-real02/manifest.json")).toBeNull();
    expect(await trendScans()).toEqual(["20261217T090000Z-real01"]);

    // The next scan builds on the restored one.
    const real3 = await runScan({ ...base, scanId: "20261217T120000Z-real03", source: realish(2) });
    expect(real3.status).toBe("completed");
  });

  it("a real scan over demo data starts fresh, without the demo trend history", async () => {
    const { base, trendScans } = store();
    await runScan({ ...base, scanId: "20261217T090000Z-demo01", source: new SyntheticTenantSource({ items: 1_000 }) });
    const real = await runScan({ ...base, scanId: "20261217T100000Z-real01", source: realish(1) });
    expect(real.status).toBe("completed");
    expect(await trendScans()).toEqual(["20261217T100000Z-real01"]);
  });
});
