import { z } from "zod";
import type { ChangeCounts } from "./change-log.ts";

// ---------------------------------------------------------------------------
// Scans
// ---------------------------------------------------------------------------

export const scanDepths = ["structure", "content", "permissions", "versions"] as const;
export type ScanDepth = (typeof scanDepths)[number];

export const scanModes = ["incremental", "full"] as const;
export type ScanMode = (typeof scanModes)[number];

export const scanStatuses = ["queued", "running", "completed", "failed", "cancelled", "skipped"] as const;
export type ScanStatus = (typeof scanStatuses)[number];

export type AuthMode = "app" | "delegated" | "synthetic";

export interface ScanProgress {
  phase: string;
  sitesDone: number;
  sitesTotal: number;
  drivesDone: number;
  drivesTotal: number;
  items: number;
  itemsPerSecond: number;
  throttledSeconds: number;
  errors: number;
}

export interface ScanStats {
  sites: number;
  drives: number;
  items: number;
  files: number;
  folders: number;
  fileBytes: number;
  principals: number;
  securables: number;
  grants: number;
  links: number;
  apiCalls: number;
  throttledSeconds: number;
  errors: number;
  durationSeconds: number;
  sitesVisible: number;
  sitesAccessDenied: number;
  sitesLocked: number;
  /** Differences from the snapshot this scan built on; absent on a first scan. */
  changes?: ChangeCounts;
}

export interface Scan {
  scanId: string;
  status: ScanStatus;
  trigger: string; // "nightly" | "weekly-perms" | "queue" | "cli" ...
  requestedBy: string; // caller id
  depth: ScanDepth[];
  mode: ScanMode;
  scope: ScanScope;
  authMode?: AuthMode;
  authIdentity?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress?: ScanProgress;
  stats?: ScanStats;
  error?: string;
  /** Set when this scan produced the snapshot that is (or was) published. */
  snapshotPublished?: boolean;
}

export const scanScopeSchema = z.union([
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("sharepoint") }),
  z.object({ kind: z.literal("onedrive") }),
  z.object({ kind: z.literal("sites"), siteIds: z.array(z.string().min(1)).min(1).max(500) }),
]);
export type ScanScope = z.infer<typeof scanScopeSchema>;

/** Message placed on the scan queue. Validated strictly by the scanner before acting. */
export const scanRequestMessageSchema = z
  .object({
    v: z.literal(1),
    scanId: z.string().regex(/^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{6}$/),
    depth: z.array(z.enum(scanDepths)).min(1),
    mode: z.enum(scanModes),
    scope: scanScopeSchema,
    requestedBy: z.string().min(1).max(200),
  })
  .strict();
export type ScanRequestMessage = z.infer<typeof scanRequestMessageSchema>;

export function newScanId(now = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `${ts}-${rand}`;
}

// ---------------------------------------------------------------------------
// Scan work queue (resumable steps)
// ---------------------------------------------------------------------------

export type TaskState = "pending" | "running" | "done" | "failed";

export interface ScanTask {
  scanId: string;
  taskId: string;
  kind: "principals" | "sites" | "site" | "drive" | "permissions" | "rollup" | "publish";
  target?: string;
  state: TaskState;
  attempt: number;
  cursor?: string;
  error?: string;
  etag?: string;
}

// ---------------------------------------------------------------------------
// Scanner-owned state, settings, views, audit, locks
// ---------------------------------------------------------------------------

export interface DriveState {
  driveGraphId: string;
  siteGraphId: string;
  deltaLink?: string;
  lastFullScan?: string;
  lastScan?: string;
}

export const settingsSchema = z.object({
  staleDays: z.number().int().min(30).max(3650).default(1095),
  largeFileMb: z.number().int().min(1).max(1_000_000).default(1024),
  inactiveSiteDays: z.number().int().min(7).max(3650).default(180),
  departedNoSignInDays: z.number().int().min(7).max(3650).default(90),
  snapshotsToKeep: z.number().int().min(1).max(60).default(6),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaultSettings: Settings = settingsSchema.parse({});

export interface SavedView {
  userId: string;
  viewId: string;
  name: string;
  operation: string;
  params: Record<string, unknown>;
  createdAt: string;
}

export interface AuditEvent {
  at: string;
  actor: string;
  via: string;
  action: string;
  target?: string;
  details?: Record<string, unknown>;
}

export interface Lock {
  name: string;
  holder: string;
  expiresAt: string;
  etag: string;
}

// ---------------------------------------------------------------------------
// Snapshot manifest
// ---------------------------------------------------------------------------

export const SNAPSHOT_SCHEMA_VERSION = 1;

export const snapshotManifestSchema = z.object({
  scanId: z.string(),
  schemaVersion: z.number().int(),
  createdAt: z.string(),
  depth: z.array(z.enum(scanDepths)),
  /** Reference time and stale threshold behind the snapshot's age and stale figures (absent on older snapshots). */
  asOf: z.string().optional(),
  staleDays: z.number().int().optional(),
  coverage: z.object({
    authMode: z.enum(["app", "delegated", "synthetic"]),
    identity: z.string(),
    sitesVisible: z.number().int(),
    sitesAccessDenied: z.number().int(),
    sitesLocked: z.number().int().default(0),
    partial: z.boolean(),
  }),
  files: z.array(
    z.object({
      table: z.string(),
      path: z.string(), // relative to the snapshot folder
      bytes: z.number().int(),
      rows: z.number().int(),
    }),
  ),
});
export type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
  total?: number;
};
