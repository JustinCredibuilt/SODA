import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

/** Thin helper around a DuckDB working database used while building a snapshot. */
export class WorkDb {
  private constructor(
    private readonly inst: DuckDBInstance,
    readonly conn: DuckDBConnection,
    readonly dir: string,
  ) {}

  static async open(dir: string, memoryLimit = "1200MB"): Promise<WorkDb> {
    mkdirSync(dir, { recursive: true });
    const inst = await DuckDBInstance.create(join(dir, "work.duckdb"), {
      memory_limit: memoryLimit,
      temp_directory: join(dir, "spill"),
      preserve_insertion_order: "false",
    });
    return new WorkDb(inst, await inst.connect(), dir);
  }

  private chain: Promise<unknown> = Promise.resolve();

  /** One statement at a time on the shared connection (site workers run concurrently). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async exec(sql: string, params?: Record<string, unknown>): Promise<number> {
    const res = await this.serial(() => (params ? this.conn.run(sql, params as never) : this.conn.run(sql)));
    return Number(res.rowsChanged ?? 0);
  }

  async rows<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T[]> {
    const r = await this.serial(() => (params ? this.conn.runAndReadAll(sql, params as never) : this.conn.runAndReadAll(sql)));
    return r.getRowObjectsJS().map((row) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) o[k] = typeof v === "bigint" ? Number(v) : v instanceof Date ? v.toISOString() : v;
      return o as T;
    });
  }

  async one<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T> {
    const [row] = await this.rows<T>(sql, params);
    if (!row) throw new Error(`Query returned no rows: ${sql.slice(0, 80)}`);
    return row;
  }

  /** Batches JSON rows to temp files and bulk-inserts them with read_json (fast, typed). */
  stager(table: string, columns: Record<string, string>, batchSize = 50_000): Stager {
    return new Stager(this, table, columns, batchSize);
  }

  close(removeFiles = true): void {
    this.conn.closeSync();
    this.inst.closeSync();
    if (removeFiles) rmSync(this.dir, { recursive: true, force: true });
  }
}

export class Stager {
  private buf: string[] = [];
  private n = 0;
  rowsWritten = 0;

  constructor(
    private readonly db: WorkDb,
    private readonly table: string,
    private readonly columns: Record<string, string>,
    private readonly batchSize: number,
  ) {}

  async create(): Promise<void> {
    const cols = Object.entries(this.columns)
      .map(([k, t]) => `${k} ${t}`)
      .join(", ");
    await this.db.exec(`CREATE OR REPLACE TABLE ${this.table} (${cols})`);
  }

  async add(row: Record<string, unknown>): Promise<void> {
    this.buf.push(JSON.stringify(row));
    if (this.buf.length >= this.batchSize) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.buf.length === 0) return;
    const file = join(this.db.dir, `${this.table}-${this.n++}.jsonl`);
    writeFileSync(file, this.buf.join("\n") + "\n");
    this.rowsWritten += this.buf.length;
    this.buf = [];
    const spec = Object.entries(this.columns)
      .map(([k, t]) => `${k}: '${t}'`)
      .join(", ");
    await this.db.exec(
      `INSERT INTO ${this.table} SELECT * FROM read_json('${file}', format = 'newline_delimited', columns = {${spec}})`,
    );
    rmSync(file, { force: true });
  }
}
