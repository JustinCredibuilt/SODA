import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SodaError, changeLogPaths, snapshotManifestSchema, snapshotPaths, trendsTable, type BlobStore, type MetaStore, type SnapshotManifest } from "@soda/core";
import { WorkDb } from "./work-db.ts";

export interface SnapshotInfo {
  scanId: string;
  createdAt: string;
  current: boolean;
  demo: boolean;
  identity: string;
  depth: string[];
  sites: number;
  items: number;
}

/** Every published snapshot in the store, newest first. */
export async function listSnapshots(blobs: BlobStore, meta: MetaStore): Promise<SnapshotInfo[]> {
  const cur = (await meta.getState("current_scan_id"))?.value;
  const ids = new Set((await blobs.list("scans/")).map((p) => /^scans\/([^/]+)\/manifest\.json$/.exec(p)?.[1]).filter((x): x is string => !!x));
  const out: SnapshotInfo[] = [];
  for (const id of ids) {
    const m = await readManifest(blobs, id);
    if (!m) continue;
    out.push({
      scanId: id,
      createdAt: m.createdAt,
      current: id === cur,
      demo: m.coverage.authMode === "synthetic",
      identity: m.coverage.identity,
      depth: m.depth,
      sites: m.coverage.sitesVisible,
      items: m.files.find((f) => f.table === "item")?.rows ?? 0,
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function readManifest(blobs: BlobStore, id: string): Promise<SnapshotManifest | null> {
  const t = await blobs.getText(snapshotPaths.manifest(id));
  return t ? snapshotManifestSchema.parse(JSON.parse(t)) : null;
}

/**
 * Make an older snapshot the current one (the API picks it up within a minute).
 * With `discardNewer`, snapshots newer than it are deleted and dropped from the trend history,
 * so the next scan builds on the chosen one and growth reports don't compare against discarded data.
 */
export async function useSnapshot(o: { blobs: BlobStore; meta: MetaStore; workDir: string; scanId: string; discardNewer?: boolean }): Promise<{ discarded: string[] }> {
  const target = await readManifest(o.blobs, o.scanId);
  if (!target) throw SodaError.notFound(`Snapshot ${o.scanId}`);
  const all = await listSnapshots(o.blobs, o.meta);
  const newer = all.filter((s) => s.createdAt > target.createdAt).map((s) => s.scanId);
  const cur = await o.meta.getState("current_scan_id");
  await o.meta.setState("current_scan_id", o.scanId, cur?.etag);
  if (!o.discardNewer || !newer.length) return { discarded: [] };

  for (const id of newer) {
    await o.blobs.deletePrefix(`scans/${id}/`);
    await o.blobs.deletePrefix(changeLogPaths.dir(id));
  }
  // Drop their rows from the trend history.
  const dir = join(o.workDir, `use-snapshot-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const prev = join(dir, "prev.parquet");
    try {
      await o.blobs.getToFile(snapshotPaths.trends, prev);
    } catch {
      return { discarded: newer };
    }
    const db = await WorkDb.open(dir);
    try {
      const out = join(dir, "trends.parquet");
      const list = newer.map((id) => `'${id.replace(/'/g, "''")}'`).join(", ");
      await db.exec(`COPY (SELECT * FROM read_parquet('${prev}') WHERE scan_id NOT IN (${list}) ORDER BY ${trendsTable.orderBy}) TO '${out}' (FORMAT parquet, COMPRESSION zstd)`);
      await o.blobs.putFile(snapshotPaths.trends, out);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { discarded: newer };
}
