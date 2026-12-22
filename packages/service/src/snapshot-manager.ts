import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  SodaError,
  snapshotManifestSchema,
  snapshotPaths,
  type BlobStore,
  type Logger,
  type MetaStore,
  type QueryStore,
  type SnapshotManifest,
} from "@soda/core";

export interface SnapshotManagerOptions {
  meta: MetaStore;
  blobs: BlobStore;
  queries: QueryStore & { setTrendsFile?(path: string | null): void };
  cacheDir: string;
  logger: Logger;
  /** How often to check for a newer snapshot. 0 = check on every call (CLI). */
  pollSeconds: number;
}

/**
 * Keeps the QueryStore pointed at the current snapshot: downloads its files to a local cache,
 * opens them, and swaps when the scanner publishes a newer one. Old caches are removed.
 */
export class SnapshotManager {
  private lastCheck = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly o: SnapshotManagerOptions) {}

  current(): SnapshotManifest | null {
    return this.o.queries.current();
  }

  /** Check for a newer snapshot on the next call instead of waiting for the poll interval. */
  checkSoon(): void {
    this.lastCheck = 0;
  }

  /** Ensure the latest snapshot is loaded. Throws UNAVAILABLE if no scan has been published yet. */
  async ensure(): Promise<SnapshotManifest> {
    const now = Date.now();
    if (this.current() && now - this.lastCheck < this.o.pollSeconds * 1000) return this.current()!;
    if (!this.loading) {
      this.loading = this.refresh().finally(() => {
        this.loading = null;
        this.lastCheck = Date.now();
      });
    }
    await this.loading;
    const m = this.current();
    if (!m) throw SodaError.unavailable("No scan has been published yet. Run a scan first.");
    return m;
  }

  private async refresh(): Promise<void> {
    const state = await this.o.meta.getState("current_scan_id");
    if (!state) return;
    if (this.current()?.scanId === state.value) return;
    const scanId = state.value;
    const text = await this.o.blobs.getText(snapshotPaths.manifest(scanId));
    if (!text) throw SodaError.unavailable(`Snapshot ${scanId} has no manifest`);
    const manifest = snapshotManifestSchema.parse(JSON.parse(text));
    const dir = join(this.o.cacheDir, scanId);
    const done = join(dir, ".complete");
    if (!existsSync(done)) {
      const t0 = Date.now();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      for (const f of manifest.files) await this.o.blobs.getToFile(`${snapshotPaths.snapshotDir(scanId)}/${f.path}`, join(dir, f.path));
      await this.o.blobs.getToFile(snapshotPaths.trends, join(dir, "_trends.parquet")).catch(() => undefined);
      const { writeFileSync } = await import("node:fs");
      writeFileSync(done, new Date().toISOString());
      this.o.logger.info("snapshot downloaded", { scanId, ms: Date.now() - t0 });
    }
    this.o.queries.setTrendsFile?.(existsSync(join(dir, "_trends.parquet")) ? join(dir, "_trends.parquet") : null);
    await this.o.queries.open(dir, manifest);
    this.o.logger.info("snapshot loaded", { scanId });
    // remove other cached snapshots
    for (const d of readdirSync(this.o.cacheDir, { withFileTypes: true })) {
      if (d.isDirectory() && d.name !== scanId) rmSync(join(this.o.cacheDir, d.name), { recursive: true, force: true });
    }
  }
}
