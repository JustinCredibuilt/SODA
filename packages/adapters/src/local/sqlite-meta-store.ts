import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  SodaError,
  defaultSettings,
  settingsSchema,
  type AuditEvent,
  type DriveState,
  type Lock,
  type MetaStore,
  type SavedView,
  type Scan,
  type ScanTask,
  type Settings,
} from "@soda/core";

/** MetaStore on SQLite (Node's built-in driver). Used for local/dev/self-hosted runs and tests. */
export class SqliteMetaStore implements MetaStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS scans (scan_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (scan_id TEXT NOT NULL, task_id TEXT NOT NULL, body TEXT NOT NULL, etag TEXT NOT NULL, PRIMARY KEY (scan_id, task_id));
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, etag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS drive_state (drive_graph_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS views (user_id TEXT NOT NULL, view_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (user_id, view_id));
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TEXT NOT NULL, etag TEXT NOT NULL);
    `);
  }

  // ---- scans ---------------------------------------------------------------
  async putScan(scan: Scan): Promise<void> {
    this.db
      .prepare(`INSERT INTO scans (scan_id, created_at, body) VALUES (?, ?, ?) ON CONFLICT(scan_id) DO UPDATE SET body = excluded.body`)
      .run(scan.scanId, scan.createdAt, JSON.stringify(scan));
  }

  async getScan(scanId: string): Promise<Scan | null> {
    const row = this.db.prepare(`SELECT body FROM scans WHERE scan_id = ?`).get(scanId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as Scan) : null;
  }

  async deleteScan(scanId: string): Promise<void> {
    this.db.prepare(`DELETE FROM scans WHERE scan_id = ?`).run(scanId);
  }

  async listScans(limit: number, before?: string): Promise<Scan[]> {
    const rows = (
      before
        ? this.db.prepare(`SELECT body FROM scans WHERE scan_id < ? ORDER BY scan_id DESC LIMIT ?`).all(before, limit)
        : this.db.prepare(`SELECT body FROM scans ORDER BY scan_id DESC LIMIT ?`).all(limit)
    ) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Scan);
  }

  // ---- tasks ---------------------------------------------------------------
  async putTasks(tasks: ScanTask[]): Promise<void> {
    const stmt = this.db.prepare(
      `INSERT INTO tasks (scan_id, task_id, body, etag) VALUES (?, ?, ?, ?) ON CONFLICT(scan_id, task_id) DO NOTHING`,
    );
    this.db.exec("BEGIN");
    try {
      for (const t of tasks) stmt.run(t.scanId, t.taskId, JSON.stringify({ ...t, etag: undefined }), randomUUID());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async listTasks(scanId: string): Promise<ScanTask[]> {
    const rows = this.db.prepare(`SELECT body, etag FROM tasks WHERE scan_id = ? ORDER BY task_id`).all(scanId) as {
      body: string;
      etag: string;
    }[];
    return rows.map((r) => ({ ...(JSON.parse(r.body) as ScanTask), etag: r.etag }));
  }

  async updateTask(task: ScanTask): Promise<ScanTask> {
    const etag = randomUUID();
    const body = JSON.stringify({ ...task, etag: undefined });
    const res = task.etag
      ? this.db.prepare(`UPDATE tasks SET body = ?, etag = ? WHERE scan_id = ? AND task_id = ? AND etag = ?`).run(body, etag, task.scanId, task.taskId, task.etag)
      : this.db.prepare(`UPDATE tasks SET body = ?, etag = ? WHERE scan_id = ? AND task_id = ?`).run(body, etag, task.scanId, task.taskId);
    if (res.changes === 0) throw SodaError.conflict(`Task ${task.taskId} was changed by someone else`);
    return { ...task, etag };
  }

  // ---- state ---------------------------------------------------------------
  async getState(key: string): Promise<{ value: string; etag: string } | null> {
    const row = this.db.prepare(`SELECT value, etag FROM state WHERE key = ?`).get(key) as { value: string; etag: string } | undefined;
    return row ?? null;
  }

  async setState(key: string, value: string, etag?: string): Promise<void> {
    const next = randomUUID();
    if (etag) {
      const res = this.db.prepare(`UPDATE state SET value = ?, etag = ? WHERE key = ? AND etag = ?`).run(value, next, key, etag);
      if (res.changes === 0) throw SodaError.conflict(`State '${key}' was changed by someone else`);
      return;
    }
    this.db
      .prepare(`INSERT INTO state (key, value, etag) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, etag = excluded.etag`)
      .run(key, value, next);
  }

  async getDriveState(driveGraphId: string): Promise<DriveState | null> {
    const row = this.db.prepare(`SELECT body FROM drive_state WHERE drive_graph_id = ?`).get(driveGraphId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as DriveState) : null;
  }

  async putDriveStates(states: DriveState[]): Promise<void> {
    const stmt = this.db.prepare(
      `INSERT INTO drive_state (drive_graph_id, body) VALUES (?, ?) ON CONFLICT(drive_graph_id) DO UPDATE SET body = excluded.body`,
    );
    this.db.exec("BEGIN");
    try {
      for (const s of states) stmt.run(s.driveGraphId, JSON.stringify(s));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- settings & views ----------------------------------------------------
  async getSettings(): Promise<Settings> {
    const row = this.db.prepare(`SELECT body FROM settings WHERE id = 'app'`).get() as { body: string } | undefined;
    return row ? settingsSchema.parse(JSON.parse(row.body)) : { ...defaultSettings };
  }

  async putSettings(settings: Settings): Promise<void> {
    this.db
      .prepare(`INSERT INTO settings (id, body) VALUES ('app', ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body`)
      .run(JSON.stringify(settingsSchema.parse(settings)));
  }

  async listViews(userId: string): Promise<SavedView[]> {
    const rows = this.db.prepare(`SELECT body FROM views WHERE user_id = ? ORDER BY view_id`).all(userId) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as SavedView);
  }

  async putView(view: SavedView): Promise<void> {
    this.db
      .prepare(`INSERT INTO views (user_id, view_id, body) VALUES (?, ?, ?) ON CONFLICT(user_id, view_id) DO UPDATE SET body = excluded.body`)
      .run(view.userId, view.viewId, JSON.stringify(view));
  }

  async deleteView(userId: string, viewId: string): Promise<void> {
    this.db.prepare(`DELETE FROM views WHERE user_id = ? AND view_id = ?`).run(userId, viewId);
  }

  // ---- audit ---------------------------------------------------------------
  async appendAudit(event: AuditEvent): Promise<void> {
    this.db.prepare(`INSERT INTO audit (at, body) VALUES (?, ?)`).run(event.at, JSON.stringify(event));
  }

  async listAudit(limit: number): Promise<AuditEvent[]> {
    const rows = this.db.prepare(`SELECT body FROM audit ORDER BY id DESC LIMIT ?`).all(limit) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as AuditEvent);
  }

  // ---- locks ---------------------------------------------------------------
  async acquireLock(name: string, holder: string, ttlSeconds: number): Promise<Lock | null> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const etag = randomUUID();
    const res = this.db
      .prepare(
        `INSERT INTO locks (name, holder, expires_at, etag) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at, etag = excluded.etag
         WHERE locks.expires_at < ?`,
      )
      .run(name, holder, expiresAt, etag, now.toISOString());
    return res.changes > 0 ? { name, holder, expiresAt, etag } : null;
  }

  async renewLock(lock: Lock, ttlSeconds: number): Promise<Lock> {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const etag = randomUUID();
    const res = this.db
      .prepare(`UPDATE locks SET expires_at = ?, etag = ? WHERE name = ? AND etag = ?`)
      .run(expiresAt, etag, lock.name, lock.etag);
    if (res.changes === 0) throw SodaError.conflict(`Lost lock '${lock.name}'`);
    return { ...lock, expiresAt, etag };
  }

  async releaseLock(lock: Lock): Promise<void> {
    this.db.prepare(`DELETE FROM locks WHERE name = ? AND etag = ?`).run(lock.name, lock.etag);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
