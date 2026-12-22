import { randomUUID } from "node:crypto";
import { RestError, TableClient, type TableEntity } from "@azure/data-tables";
import type { TokenCredential } from "@azure/identity";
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

/** Table names (must match deploy/main.bicep). */
export const metaTables = {
  scans: "scans",
  tasks: "scantasks",
  drives: "drives",
  state: "state",
  settings: "settings",
  views: "views",
  audit: "audit",
  locks: "locks",
} as const;

type Body = TableEntity<{ body: string }>;

export interface AzureTableMetaStoreOptions {
  /** e.g. https://<account>.table.core.windows.net */
  endpoint?: string;
  credential?: TokenCredential;
  /** Dev/test only (Azurite). Production uses Entra ID; shared keys are disabled on the account. */
  connectionString?: string;
  /** Create tables if missing (dev/test). In Azure, Bicep creates them. */
  createTables?: boolean;
}

/**
 * MetaStore on Azure Table Storage. Key design: docs/dev/10-azure-deployment.md §5.
 * Only point reads, single-partition range scans and ETag-conditional writes are used.
 */
export class AzureTableMetaStore implements MetaStore {
  private readonly clients = new Map<string, TableClient>();
  private ready: Promise<void> | null = null;

  constructor(private readonly o: AzureTableMetaStoreOptions) {}

  private t(name: string): TableClient {
    let c = this.clients.get(name);
    if (!c) {
      c = this.o.connectionString
        ? TableClient.fromConnectionString(this.o.connectionString, name, { allowInsecureConnection: true })
        : new TableClient(this.o.endpoint!, name, this.o.credential!);
      this.clients.set(name, c);
    }
    return c;
  }

  private async init(): Promise<void> {
    if (!this.o.createTables) return;
    this.ready ??= Promise.all(Object.values(metaTables).map((n) => this.t(n).createTable().catch(ignore409))).then(() => undefined);
    await this.ready;
  }

  private async getBody<T>(table: string, pk: string, rk: string): Promise<{ value: T; etag: string } | null> {
    await this.init();
    try {
      const e = await this.t(table).getEntity<{ body: string }>(pk, rk);
      return { value: JSON.parse(e.body) as T, etag: e.etag };
    } catch (err) {
      if (err instanceof RestError && err.statusCode === 404) return null;
      throw err;
    }
  }

  private async upsert(table: string, pk: string, rk: string, value: unknown): Promise<void> {
    await this.init();
    await this.t(table).upsertEntity<Body>({ partitionKey: pk, rowKey: rk, body: JSON.stringify(value) }, "Replace");
  }

  // ---- scans ---------------------------------------------------------------
  async putScan(scan: Scan): Promise<void> {
    await this.upsert(metaTables.scans, "scan", scanRowKey(scan.scanId), scan);
  }

  async getScan(scanId: string): Promise<Scan | null> {
    return (await this.getBody<Scan>(metaTables.scans, "scan", scanRowKey(scanId)))?.value ?? null;
  }

  async deleteScan(scanId: string): Promise<void> {
    await this.init();
    await this.t(metaTables.scans).deleteEntity("scan", scanRowKey(scanId)).catch(ignore404);
  }

  async listScans(limit: number, before?: string): Promise<Scan[]> {
    await this.init();
    const filter = before ? `PartitionKey eq 'scan' and RowKey gt '${esc(scanRowKey(before))}'` : `PartitionKey eq 'scan'`;
    const out: Scan[] = [];
    for await (const e of this.t(metaTables.scans).listEntities<{ body: string }>({ queryOptions: { filter } })) {
      out.push(JSON.parse(e.body) as Scan);
      if (out.length >= limit) break;
    }
    return out;
  }

  // ---- tasks ---------------------------------------------------------------
  async putTasks(tasks: ScanTask[]): Promise<void> {
    await this.init();
    for (const t of tasks) {
      try {
        await this.t(metaTables.tasks).createEntity<Body>({ partitionKey: t.scanId, rowKey: t.taskId, body: JSON.stringify({ ...t, etag: undefined }) });
      } catch (e) {
        ignore409(e);
      }
    }
  }

  async listTasks(scanId: string): Promise<ScanTask[]> {
    await this.init();
    const out: ScanTask[] = [];
    for await (const e of this.t(metaTables.tasks).listEntities<{ body: string }>({ queryOptions: { filter: `PartitionKey eq '${esc(scanId)}'` } })) {
      out.push({ ...(JSON.parse(e.body) as ScanTask), etag: e.etag });
    }
    return out;
  }

  async updateTask(task: ScanTask): Promise<ScanTask> {
    await this.init();
    try {
      const r = await this.t(metaTables.tasks).updateEntity<Body>(
        { partitionKey: task.scanId, rowKey: task.taskId, body: JSON.stringify({ ...task, etag: undefined }) },
        "Replace",
        { etag: task.etag ?? "*" },
      );
      return { ...task, etag: r.etag };
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 412) throw SodaError.conflict(`Task ${task.taskId} was changed by someone else`);
      throw e;
    }
  }

  // ---- state ---------------------------------------------------------------
  async getState(key: string): Promise<{ value: string; etag: string } | null> {
    const r = await this.getBody<string>(metaTables.state, "scanner", key);
    return r ? { value: r.value, etag: r.etag } : null;
  }

  async setState(key: string, value: string, etag?: string): Promise<void> {
    await this.init();
    const entity: Body = { partitionKey: "scanner", rowKey: key, body: JSON.stringify(value) };
    try {
      if (etag) await this.t(metaTables.state).updateEntity(entity, "Replace", { etag });
      else await this.t(metaTables.state).upsertEntity(entity, "Replace");
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 412) throw SodaError.conflict(`State '${key}' was changed by someone else`);
      throw e;
    }
  }

  async getDriveState(driveGraphId: string): Promise<DriveState | null> {
    return (await this.getBody<DriveState>(metaTables.drives, "drive", keySafe(driveGraphId)))?.value ?? null;
  }

  async putDriveStates(states: DriveState[]): Promise<void> {
    await this.init();
    // Same partition → transactional batches of up to 100.
    for (let i = 0; i < states.length; i += 100) {
      const actions = states.slice(i, i + 100).map((s) => ["upsert", { partitionKey: "drive", rowKey: keySafe(s.driveGraphId), body: JSON.stringify(s) }, "Replace"] as const);
      await this.t(metaTables.drives).submitTransaction(actions as never);
    }
  }

  // ---- settings & views ----------------------------------------------------
  async getSettings(): Promise<Settings> {
    const r = await this.getBody<Settings>(metaTables.settings, "app", "settings");
    return r ? settingsSchema.parse(r.value) : { ...defaultSettings };
  }

  async putSettings(settings: Settings): Promise<void> {
    await this.upsert(metaTables.settings, "app", "settings", settingsSchema.parse(settings));
  }

  async listViews(userId: string): Promise<SavedView[]> {
    await this.init();
    const out: SavedView[] = [];
    for await (const e of this.t(metaTables.views).listEntities<{ body: string }>({ queryOptions: { filter: `PartitionKey eq '${esc(keySafe(userId))}'` } })) out.push(JSON.parse(e.body) as SavedView);
    return out;
  }

  async putView(view: SavedView): Promise<void> {
    await this.upsert(metaTables.views, keySafe(view.userId), keySafe(view.viewId), view);
  }

  async deleteView(userId: string, viewId: string): Promise<void> {
    await this.init();
    await this.t(metaTables.views).deleteEntity(keySafe(userId), keySafe(viewId)).catch(ignore404);
  }

  // ---- audit ---------------------------------------------------------------
  async appendAudit(event: AuditEvent): Promise<void> {
    await this.init();
    const at = new Date(event.at);
    await this.t(metaTables.audit).createEntity<Body>({ partitionKey: monthKey(at), rowKey: `${invertedTime(at)}-${randomUUID()}`, body: JSON.stringify(event) });
  }

  async listAudit(limit: number): Promise<AuditEvent[]> {
    await this.init();
    const out: AuditEvent[] = [];
    const d = new Date();
    for (let m = 0; m < 24 && out.length < limit; m++) {
      const month = monthKey(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - m, 1)));
      for await (const e of this.t(metaTables.audit).listEntities<{ body: string }>({ queryOptions: { filter: `PartitionKey eq '${month}'` } })) {
        out.push(JSON.parse(e.body) as AuditEvent);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // ---- locks ---------------------------------------------------------------
  async acquireLock(name: string, holder: string, ttlSeconds: number): Promise<Lock | null> {
    await this.init();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const body = JSON.stringify({ holder, expiresAt });
    try {
      const r = await this.t(metaTables.locks).createEntity<Body>({ partitionKey: "lock", rowKey: name, body });
      return { name, holder, expiresAt, etag: r.etag! };
    } catch (e) {
      if (!(e instanceof RestError && e.statusCode === 409)) throw e;
    }
    const cur = await this.getBody<{ holder: string; expiresAt: string }>(metaTables.locks, "lock", name);
    if (!cur) return this.acquireLock(name, holder, ttlSeconds);
    if (new Date(cur.value.expiresAt).getTime() > Date.now()) return null;
    try {
      const r = await this.t(metaTables.locks).updateEntity<Body>({ partitionKey: "lock", rowKey: name, body }, "Replace", { etag: cur.etag });
      return { name, holder, expiresAt, etag: r.etag! };
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 412) return null;
      throw e;
    }
  }

  async renewLock(lock: Lock, ttlSeconds: number): Promise<Lock> {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    try {
      const r = await this.t(metaTables.locks).updateEntity<Body>({ partitionKey: "lock", rowKey: lock.name, body: JSON.stringify({ holder: lock.holder, expiresAt }) }, "Replace", { etag: lock.etag });
      return { ...lock, expiresAt, etag: r.etag! };
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 412) throw SodaError.conflict(`Lost lock '${lock.name}'`);
      throw e;
    }
  }

  async releaseLock(lock: Lock): Promise<void> {
    await this.t(metaTables.locks).deleteEntity("lock", lock.name, { etag: lock.etag }).catch(ignore404);
  }
}

/** Newest-first ordering: invert the timestamp digits of the scan ID ("20261214T090000Z-abc123"). */
export function scanRowKey(scanId: string): string {
  const m = scanId.match(/^(\d{8})T(\d{6})Z(.*)$/);
  if (!m) return `~${scanId}`;
  const inv = (s: string) => s.replace(/\d/g, (d) => String(9 - Number(d)));
  return `${inv(m[1]!)}T${inv(m[2]!)}Z${m[3]}`;
}

function invertedTime(d: Date): string {
  return (9_999_999_999_999 - d.getTime()).toString().padStart(13, "0");
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Table keys can't contain / \ # ? or control characters. */
function keySafe(s: string): string {
  return /[/\\#?\u0000-\u001f\u007f-\u009f]/.test(s) ? `b64_${Buffer.from(s).toString("base64url")}` : s;
}

function esc(s: string): string {
  return s.replaceAll("'", "''");
}

function ignore409(e: unknown) {
  if (e instanceof RestError && e.statusCode === 409) return;
  throw e;
}

function ignore404(e: unknown) {
  if (e instanceof RestError && e.statusCode === 404) return;
  throw e;
}
