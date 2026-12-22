import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SNAPSHOT_SCHEMA_VERSION,
  changeLogPaths,
  snapshotManifestSchema,
  snapshotPaths,
  type BlobStore,
  type ChangeLogInfo,
  type Logger,
  type QueryStore,
  type SnapshotManifest,
} from "@soda/core";

export type ChangeLogResult = { file: string; info: ChangeLogInfo } | { reason: string };

/** Local copies to keep. */
const CACHE = 12;

/**
 * Change logs by scan. The scanner publishes one with each scan; for scans made before it did, this compares the two
 * stored snapshots instead (the first time someone opens that scan) and keeps the result in the local cache.
 */
export class ChangeLogs {
  private readonly pending = new Map<string, Promise<ChangeLogResult>>();
  /** Comparing downloads two snapshots, so one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: { blobs: BlobStore; queries: QueryStore; dir: string; logger: Logger }) {}

  /** `scanId` must be the ID of an existing scan: it becomes part of a path. */
  get(scanId: string): Promise<ChangeLogResult> {
    let p = this.pending.get(scanId);
    if (!p) {
      p = this.load(scanId).finally(() => this.pending.delete(scanId));
      this.pending.set(scanId, p);
    }
    return p;
  }

  private async load(scanId: string): Promise<ChangeLogResult> {
    const dir = join(this.o.dir, scanId);
    const file = join(dir, "log.parquet");
    const infoFile = join(dir, "info.json");
    if (existsSync(infoFile)) return { file, info: JSON.parse(readFileSync(infoFile, "utf8")) as ChangeLogInfo };

    const published = await this.o.blobs.getText(changeLogPaths.info(scanId));
    if (published) {
      mkdirSync(dir, { recursive: true });
      await this.o.blobs.getToFile(changeLogPaths.log(scanId), file);
      return this.keep(scanId, JSON.parse(published) as ChangeLogInfo);
    }
    const run = this.queue.then(() => this.compare(scanId, dir));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private keep(scanId: string, info: ChangeLogInfo): ChangeLogResult {
    const dir = join(this.o.dir, scanId);
    writeFileSync(join(dir, "info.json"), JSON.stringify(info)); // last: marks the folder complete
    const old = readdirSync(this.o.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== scanId && existsSync(join(this.o.dir, d.name, "info.json")))
      .map((d) => ({ name: d.name, at: statSync(join(this.o.dir, d.name, "info.json")).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(CACHE - 1);
    for (const d of old) {
      try {
        rmSync(join(this.o.dir, d.name), { recursive: true, force: true });
      } catch {
        /* still being read; next time */
      }
    }
    return { file: join(dir, "log.parquet"), info };
  }

  private async compare(scanId: string, dir: string): Promise<ChangeLogResult> {
    const { blobs, logger } = this.o;
    const cur = await this.manifest(scanId);
    if (!cur) return { reason: "This scan's snapshot is no longer stored, and it was made before SODA kept change logs, so there's nothing left to compare." };
    const ids = [...new Set((await blobs.list("scans/")).map((p) => /^scans\/([^/]+)\/manifest\.json$/.exec(p)?.[1]).filter((x): x is string => !!x))];
    let prev: SnapshotManifest | null = null;
    for (const id of ids) {
      const m = await this.manifest(id);
      if (m && m.createdAt < cur.createdAt && (!prev || m.createdAt > prev.createdAt) && m.schemaVersion === SNAPSHOT_SCHEMA_VERSION && (m.coverage.authMode === "synthetic") === (cur.coverage.authMode === "synthetic")) prev = m;
    }
    if (!prev || cur.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return { reason: "There's no earlier snapshot to compare this scan with. Changes appear from the second scan on." };

    const t0 = Date.now();
    const tmp = join(this.o.dir, `_compare-${scanId}`);
    rmSync(tmp, { recursive: true, force: true });
    try {
      const get = async (m: SnapshotManifest, name: string) => {
        const to = join(tmp, name);
        mkdirSync(to, { recursive: true });
        for (const f of m.files) await blobs.getToFile(`${snapshotPaths.snapshotDir(m.scanId)}/${f.path}`, join(to, f.path));
        return to;
      };
      const out = join(tmp, "log.parquet");
      const f = await this.o.queries.deriveChanges({ dir: await get(cur, "cur"), prevDir: await get(prev, "prev"), out, permissionsRead: cur.depth.includes("permissions"), prevAt: prev.asOf ?? prev.createdAt });
      mkdirSync(dir, { recursive: true });
      renameSync(out, join(dir, "log.parquet"));
      logger.info("change log built from stored snapshots", { scanId, from: prev.scanId, rows: f.n, ms: Date.now() - t0 });
      return this.keep(scanId, { scanId, fromScanId: prev.scanId, fromCreatedAt: prev.createdAt, rows: f.n, permissionsCompared: f.perm_sites > 0, baselineLibraries: f.baseline_drives, baselineSites: f.baseline_sites });
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows can hold a file a moment longer; the next comparison of this scan clears it */
      }
    }
  }

  private async manifest(id: string): Promise<SnapshotManifest | null> {
    const t = await this.o.blobs.getText(snapshotPaths.manifest(id));
    const m = t ? snapshotManifestSchema.safeParse(JSON.parse(t)) : null;
    return m?.success ? m.data : null;
  }
}
