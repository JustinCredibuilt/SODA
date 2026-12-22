import { existsSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { SodaError, changeLogExportSql, changeLogSql, snapshotTables, type ChangeFacts, type QueryStore, type SnapshotManifest } from "@soda/core";

export interface DuckDbQueryStoreOptions {
  /** e.g. "1200MB" — keep below the container memory so the process isn't killed. */
  memoryLimit?: string;
  threads?: number;
  /** Spill directory for large sorts/joins. */
  tempDir?: string;
}

/**
 * QueryStore over a local folder of Parquet files. Each snapshot table becomes a view
 * (`item`, `site`, …) so named queries can use plain table names.
 */
export class DuckDbQueryStore implements QueryStore {
  private instance: DuckDBInstance | null = null;
  private conn: DuckDBConnection | null = null;
  private manifest: SnapshotManifest | null = null;
  private trendsFile: string | null = null;

  constructor(private readonly opts: DuckDbQueryStoreOptions = {}) {}

  private async connection(): Promise<DuckDBConnection> {
    if (this.conn) return this.conn;
    const config: Record<string, string> = {};
    if (this.opts.memoryLimit) config.memory_limit = this.opts.memoryLimit;
    if (this.opts.threads) config.threads = String(this.opts.threads);
    if (this.opts.tempDir) config.temp_directory = this.opts.tempDir;
    this.instance = await DuckDBInstance.create(":memory:", config);
    this.conn = await this.instance.connect();
    return this.conn;
  }

  /** Optional: trends file (accumulated per-site stats across scans). */
  setTrendsFile(path: string | null): void {
    this.trendsFile = path;
  }

  async open(localDir: string, manifest: SnapshotManifest): Promise<void> {
    const conn = await this.connection();
    for (const t of snapshotTables) {
      const file = join(localDir, `${t.name}.parquet`);
      if (existsSync(file)) {
        await conn.run(`CREATE OR REPLACE VIEW ${t.name} AS SELECT * FROM read_parquet(${quote(file)})`);
      } else {
        // Table not produced by this scan depth (e.g. no permissions): expose an empty view.
        await conn.run(`CREATE OR REPLACE VIEW ${t.name} AS SELECT * FROM (SELECT ${emptyColumns(t.columns)}) WHERE false`);
      }
    }
    if (this.trendsFile && existsSync(this.trendsFile)) {
      await conn.run(`CREATE OR REPLACE VIEW site_stats AS SELECT * FROM read_parquet(${quote(this.trendsFile)})`);
    } else {
      await conn.run(
        `CREATE OR REPLACE VIEW site_stats AS SELECT * FROM (SELECT NULL::VARCHAR scan_id, NULL::TIMESTAMP scanned_at, NULL::INTEGER site_key, NULL::BIGINT storage_used, NULL::BIGINT file_count, NULL::BIGINT file_bytes, NULL::INTEGER anyone_links, NULL::INTEGER external_principals) WHERE false`,
      );
    }
    this.manifest = manifest;
  }

  current(): SnapshotManifest | null {
    return this.manifest;
  }

  async all<T = Record<string, unknown>>(sql: string, params: Record<string, unknown> = {}): Promise<T[]> {
    if (!this.manifest) throw SodaError.unavailable("No scan has been loaded yet. Run a scan first.");
    const conn = await this.connection();
    const used = Object.fromEntries(Object.entries(params).filter(([k, v]) => v !== undefined && sql.includes(`$${k}`)));
    const reader = await conn.runAndReadAll(sql, used as never);
    return reader.getRowObjectsJS().map((row) => normalise(row)) as T[];
  }

  fileSource(localFile: string): string {
    return `read_parquet(${quote(localFile)})`;
  }

  async deriveChanges(o: { prevDir: string; dir: string; out: string; permissionsRead: boolean; prevAt: string }): Promise<ChangeFacts> {
    await this.connection();
    // Temp views and tables live on their own connection: they shadow the open snapshot's views there and nowhere
    // else, and share the instance's memory cap.
    const conn = await this.instance!.connect();
    try {
      for (const t of snapshotTables) {
        for (const [prefix, dir] of [["", o.dir], ["prev_", o.prevDir]] as const) {
          const file = join(dir, `${t.name}.parquet`);
          const src = existsSync(file) ? `read_parquet(${quote(file)})` : `(SELECT ${emptyColumns(t.columns)}) WHERE false`;
          await conn.run(`CREATE TEMP VIEW ${prefix}${t.name} AS SELECT * FROM ${src}`);
        }
      }
      for (const sql of changeLogSql(o)) await conn.run(sql);
      await conn.run(changeLogExportSql(o.out));
      const r = await conn.runAndReadAll(`SELECT * FROM cl_facts`);
      return normalise(r.getRowObjectsJS()[0]) as ChangeFacts;
    } finally {
      conn.closeSync();
    }
  }

  async close(): Promise<void> {
    this.conn?.closeSync();
    this.instance?.closeSync();
    this.conn = null;
    this.instance = null;
    this.manifest = null;
  }
}

function quote(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

function emptyColumns(columns: string): string {
  // "a INTEGER NOT NULL, b VARCHAR -- comment" -> "NULL::INTEGER a, NULL::VARCHAR b"
  return columns
    .replace(/--[^\n]*/g, "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const [name, type] = c.split(/\s+/);
      return `NULL::${type} ${name}`;
    })
    .join(", ");
}

/** BigInt → number (exact below 2^53), Date → ISO string, nested values recursively. */
export function normalise(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v)]));
  }
  return value;
}
