import type { ChangeFacts } from "./change-log.ts";
import type {
  AuditEvent,
  DriveState,
  Lock,
  SavedView,
  Scan,
  ScanRequestMessage,
  ScanTask,
  Settings,
  SnapshotManifest,
} from "./domain.ts";

/**
 * Runs SQL against the currently loaded snapshot. Only the service layer calls this,
 * and only with its own named queries — never with SQL supplied by a caller.
 */
export interface QueryStore {
  /** Open a snapshot stored as Parquet files in a local folder. Replaces any open snapshot. */
  open(localDir: string, manifest: SnapshotManifest): Promise<void>;
  current(): SnapshotManifest | null;
  /** `$name` placeholders, bound from `params`. */
  all<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
  /** Compare two downloaded snapshots and write the change log (see change-log.ts) to `out`. Doesn't touch the open snapshot. */
  deriveChanges(o: { prevDir: string; dir: string; out: string; permissionsRead: boolean; prevAt: string }): Promise<ChangeFacts>;
  /** SQL table expression over a local Parquet file, for use in named queries. */
  fileSource(localFile: string): string;
  close(): Promise<void>;
}

/** Small relational metadata. Implementations: azure-table, sqlite. */
export interface MetaStore {
  // scans
  putScan(scan: Scan): Promise<void>;
  getScan(scanId: string): Promise<Scan | null>;
  listScans(limit: number, before?: string): Promise<Scan[]>;
  deleteScan(scanId: string): Promise<void>;

  // resumable tasks
  putTasks(tasks: ScanTask[]): Promise<void>;
  listTasks(scanId: string): Promise<ScanTask[]>;
  updateTask(task: ScanTask): Promise<ScanTask>; // ETag-checked when task.etag is set

  // scanner-owned state
  getState(key: string): Promise<{ value: string; etag: string } | null>;
  setState(key: string, value: string, etag?: string): Promise<void>;
  getDriveState(driveGraphId: string): Promise<DriveState | null>;
  putDriveStates(states: DriveState[]): Promise<void>;

  // app settings and views
  getSettings(): Promise<Settings>;
  putSettings(settings: Settings): Promise<void>;
  listViews(userId: string): Promise<SavedView[]>;
  putView(view: SavedView): Promise<void>;
  deleteView(userId: string, viewId: string): Promise<void>;

  // audit
  appendAudit(event: AuditEvent): Promise<void>;
  listAudit(limit: number): Promise<AuditEvent[]>;

  // single-writer locks
  acquireLock(name: string, holder: string, ttlSeconds: number): Promise<Lock | null>;
  renewLock(lock: Lock, ttlSeconds: number): Promise<Lock>;
  releaseLock(lock: Lock): Promise<void>;

  close?(): Promise<void>;
}

/** Snapshot files. Implementations: azure-blob, fs, s3. Paths use "/" separators. */
export interface BlobStore {
  putFile(path: string, localFile: string): Promise<void>;
  putText(path: string, text: string): Promise<void>;
  getToFile(path: string, localFile: string): Promise<void>;
  getText(path: string): Promise<string | null>;
  list(prefix: string): Promise<string[]>;
  deletePrefix(prefix: string): Promise<number>;
  /** Append-only audit archive (write-once in Azure). */
  appendAuditLine?(line: string): Promise<void>;
}

/** Scan requests. API sends, scanner receives. Implementations: azure-queue, local. */
export interface ScanLauncher {
  send(message: ScanRequestMessage): Promise<void>;
  /** Take the next request, if any. Call `ack` once handled (or rejected). */
  receive(): Promise<{ message: unknown; ack: () => Promise<void> } | null>;
}

/** Tokens for the scanner. Implementations: federated, keyvault-sign, windows-store, certificate, device-code. */
export interface ScannerAuth {
  readonly mode: "app" | "delegated";
  readonly identity: string;
  /** resource: "https://graph.microsoft.com" or "https://<tenant>.sharepoint.com" */
  getToken(resource: string): Promise<string>;
}
