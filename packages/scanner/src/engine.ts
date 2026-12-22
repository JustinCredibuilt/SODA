import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CHANGE_LOGS_TO_KEEP,
  SNAPSHOT_SCHEMA_VERSION,
  SodaError,
  ageBuckets,
  changeLogExportSql,
  changeLogPaths,
  changeLogSql,
  redact,
  roleRanks,
  siteCollectionSql,
  snapshotManifestSchema,
  snapshotPaths,
  snapshotTables,
  trendsTable,
  type BlobStore,
  type ChangeFacts,
  type ChangeLogInfo,
  type DriveState,
  type Logger,
  type MetaStore,
  type Scan,
  type ScanDepth,
  type ScanMode,
  type ScanProgress,
  type ScanScope,
  type ScanStats,
  type Settings,
  type SnapshotManifest,
} from "@soda/core";
import type { PermissionPlan, SourceDrive, SourcePermissions, SourceSite, TenantSource } from "./source.ts";
import { WorkDb } from "./work-db.ts";

export interface ScanOptions {
  scanId: string;
  depth: ScanDepth[];
  mode: ScanMode;
  scope: ScanScope;
  trigger: string;
  requestedBy: string;
  source: TenantSource;
  meta: MetaStore;
  blobs: BlobStore;
  /** Local scratch folder (ephemeral disk). */
  workDir: string;
  logger: Logger;
  /** Reference time for stale/age calculations. Defaults to now. */
  asOf?: Date;
  memoryLimit?: string;
  /** Parallel site workers (bounded by the source's own throttling). */
  concurrency?: number;
}

const LOCK_NAME = "scanner";
const LOCK_TTL = 15 * 60;

/**
 * Runs one scan end to end and publishes a new snapshot. Returns the final scan record.
 * Never throws for scan failures — they are recorded on the scan; it throws only if the
 * scan record itself can't be written.
 */
export async function runScan(o: ScanOptions): Promise<Scan> {
  const log = o.logger.child({ scanId: o.scanId });
  const started = Date.now();
  const existing = await o.meta.getScan(o.scanId);
  let scan: Scan = {
    ...(existing ?? {
      scanId: o.scanId,
      createdAt: new Date().toISOString(),
      requestedBy: o.requestedBy,
      trigger: o.trigger,
      depth: o.depth,
      mode: o.mode,
      scope: o.scope,
    }),
    status: "running",
    startedAt: new Date().toISOString(),
    authMode: o.source.describe().authMode,
    authIdentity: o.source.describe().identity,
  } as Scan;

  const lock = await o.meta.acquireLock(LOCK_NAME, o.scanId, LOCK_TTL);
  if (!lock) {
    scan = { ...scan, status: "skipped", finishedAt: new Date().toISOString(), error: "Another scan is running. Request it again when that one finishes." };
    await o.meta.putScan(scan);
    log.warn("scan skipped: lock held");
    return scan;
  }
  let heldLock = lock;
  await o.meta.putScan(scan);

  const progress: ScanProgress = { phase: "starting", sitesDone: 0, sitesTotal: 0, drivesDone: 0, drivesTotal: 0, items: 0, itemsPerSecond: 0, throttledSeconds: 0, errors: 0 };
  // The source may be shared by several scans (a long-running worker), so count from where it stands now.
  const base = o.source.counters();
  const counters = () => {
    const c = o.source.counters();
    return { apiCalls: c.apiCalls - base.apiCalls, throttledSeconds: c.throttledSeconds - base.throttledSeconds };
  };
  let lastFlush = 0;
  const report = async (force = false) => {
    if (!force && Date.now() - lastFlush < 3000) return;
    lastFlush = Date.now();
    progress.itemsPerSecond = Math.round(progress.items / Math.max(1, (Date.now() - started) / 1000));
    progress.throttledSeconds = counters().throttledSeconds;
    scan = { ...scan, progress: { ...progress } };
    await o.meta.putScan(scan);
    heldLock = await o.meta.renewLock(heldLock, LOCK_TTL);
  };

  const dir = join(o.workDir, o.scanId);
  rmSync(dir, { recursive: true, force: true });
  let db: WorkDb | null = null;
  try {
    db = await WorkDb.open(dir, o.memoryLimit);
    const settings = await o.meta.getSettings();
    const asOf = o.asOf ?? new Date();
    const builder = new SnapshotBuilder(db, o, log, settings, asOf, progress, report);
    const { manifest, stats, driveStates, changes } = await builder.build();

    // ---- publish: files, then manifest, then trends, then flip the pointer ----
    progress.phase = "publishing";
    await report(true);
    for (const f of manifest.files) await o.blobs.putFile(`${snapshotPaths.snapshotDir(o.scanId)}/${f.path}`, join(dir, "out", f.path));
    await o.blobs.putText(snapshotPaths.manifest(o.scanId), JSON.stringify(manifest, null, 2));
    await o.blobs.putFile(snapshotPaths.trends, join(dir, "out-trends", `${trendsTable.name}.parquet`));
    if (changes) {
      await o.blobs.putFile(changeLogPaths.log(o.scanId), changes.file);
      await o.blobs.putText(changeLogPaths.info(o.scanId), JSON.stringify(changes.info, null, 2));
    }
    const prev = await o.meta.getState("current_scan_id");
    await o.meta.setState("current_scan_id", o.scanId, prev?.etag);
    await o.meta.putDriveStates(driveStates); // only after publish, so a failed scan never loses changes
    const pruned = await pruneSnapshots(o.blobs, o.meta, settings, o.scanId);
    if (pruned.length) log.info("pruned old snapshots", { pruned });
    await pruneChangeLogs(o.blobs);

    stats.durationSeconds = Math.round((Date.now() - started) / 1000);
    const c = counters();
    stats.apiCalls = c.apiCalls;
    stats.throttledSeconds = c.throttledSeconds;
    progress.phase = "done";
    scan = { ...scan, status: "completed", finishedAt: new Date().toISOString(), progress: { ...progress }, stats, snapshotPublished: true };
    await o.meta.putScan(scan);
    await audit(o, "scan.completed", { items: stats.items, durationSeconds: stats.durationSeconds });
    log.info("scan completed", { ...stats });
    return scan;
  } catch (err) {
    log.error("scan failed", { err });
    scan = { ...scan, status: "failed", finishedAt: new Date().toISOString(), progress: { ...progress }, error: redact(err instanceof Error ? err.message : String(err)) };
    await o.meta.putScan(scan);
    await audit(o, "scan.failed", { error: scan.error });
    return scan;
  } finally {
    db?.close(true);
    await o.meta.releaseLock(heldLock).catch(() => undefined);
  }
}

async function audit(o: ScanOptions, action: string, details: Record<string, unknown>) {
  const event = { at: new Date().toISOString(), actor: "scanner", via: o.trigger, action, target: o.scanId, details };
  await o.meta.appendAudit(event).catch(() => undefined);
  await o.blobs.appendAuditLine?.(JSON.stringify(event)).catch(() => undefined);
}

/** Keep the newest N snapshots (never the current one). */
export async function pruneSnapshots(blobs: BlobStore, _meta: MetaStore, settings: Settings, currentId: string): Promise<string[]> {
  const files = await blobs.list("scans/");
  const ids = [...new Set(files.map((f) => f.split("/")[1]!).filter(Boolean))].sort().reverse();
  const keep = new Set(ids.slice(0, settings.snapshotsToKeep));
  keep.add(currentId);
  const drop = ids.filter((id) => !keep.has(id));
  for (const id of drop) await blobs.deletePrefix(`scans/${id}/`);
  return drop;
}

/** Change logs outlive their snapshots, but not forever. */
async function pruneChangeLogs(blobs: BlobStore): Promise<void> {
  const ids = [...new Set((await blobs.list("changes/")).map((f) => f.split("/")[1]!).filter(Boolean))].sort().reverse();
  for (const id of ids.slice(CHANGE_LOGS_TO_KEEP)) await blobs.deletePrefix(changeLogPaths.dir(id));
}

// =====================================================================================

class SnapshotBuilder {
  private readonly has: (d: ScanDepth) => boolean;
  /** The previous snapshot was demo data: ignore it and its trend history. */
  private freshHistory = false;
  /** The previous snapshot included permissions, so this scan can re-check only what changed. */
  private prevHadPerms = false;
  /** The snapshot this scan builds on. */
  private prevManifest: SnapshotManifest | null = null;
  private permStats = { drivesFull: 0, itemsChecked: 0 };
  private stats: ScanStats = { sites: 0, drives: 0, items: 0, files: 0, folders: 0, fileBytes: 0, principals: 0, securables: 0, grants: 0, links: 0, apiCalls: 0, throttledSeconds: 0, errors: 0, durationSeconds: 0, sitesVisible: 0, sitesAccessDenied: 0, sitesLocked: 0 };

  constructor(
    private readonly db: WorkDb,
    private readonly o: ScanOptions,
    private readonly log: Logger,
    private readonly settings: Settings,
    private readonly asOf: Date,
    private readonly progress: ScanProgress,
    private readonly report: (force?: boolean) => Promise<void>,
  ) {
    const depth = new Set(o.depth);
    this.has = (d) => depth.has(d) || (d === "structure");
  }

  async build(): Promise<{ manifest: SnapshotManifest; stats: ScanStats; driveStates: DriveState[]; changes: { file: string; info: ChangeLogInfo } | null }> {
    const db = this.db;
    this.progress.phase = "loading previous snapshot";
    await this.report(true);
    const hadPrevious = await this.loadPrevious();

    // ---------------- staging tables ----------------
    const pStage = db.stager("p_stage", { ref: "VARCHAR", kind: "VARCHAR", entra_id: "VARCHAR", login_name: "VARCHAR", upn: "VARCHAR", display_name: "VARCHAR", email: "VARCHAR", is_external: "BOOLEAN", account_enabled: "BOOLEAN", last_sign_in: "TIMESTAMP", site_ref: "VARCHAR", prio: "INTEGER" });
    const mStage = db.stager("m_stage", { group_ref: "VARCHAR", member_ref: "VARCHAR", is_owner: "BOOLEAN", source: "VARCHAR" });
    const sStage = db.stager("s_stage", { ref: "VARCHAR", url: "VARCHAR", title: "VARCHAR", kind: "VARCHAR", template: "VARCHAR", owner_ref: "VARCHAR", group_id: "VARCHAR", is_teams: "BOOLEAN", sensitivity: "VARCHAR", sharing_cap: "VARCHAR", lock_state: "VARCHAR", created_at: "TIMESTAMP", last_activity: "TIMESTAMP", storage_used: "BIGINT", storage_quota: "BIGINT", status: "VARCHAR" });
    const dStage = db.stager("d_stage", { ref: "VARCHAR", site_ref: "VARCHAR", name: "VARCHAR", drive_type: "VARCHAR", web_url: "VARCHAR", quota_used: "BIGINT", listed: "VARCHAR" });
    const iStage = db.stager("i_stage", { seq: "BIGINT", drive_ref: "VARCHAR", ref: "VARCHAR", parent_ref: "VARCHAR", is_root: "BOOLEAN", name: "VARCHAR", is_folder: "BOOLEAN", size: "BIGINT", created_at: "TIMESTAMP", modified_at: "TIMESTAMP", created_by: "VARCHAR", modified_by: "VARCHAR", hash: "VARCHAR", deleted: "BOOLEAN" });
    const secStage = db.stager("sec_stage", { site_ref: "VARCHAR", ref: "VARCHAR", kind: "VARCHAR", drive_ref: "VARCHAR", item_ref: "VARCHAR", item_path: "VARCHAR", url: "VARCHAR" });
    /** Sites whose permissions were read in this scan. Every other site keeps its previous permission data. */
    const okStage = db.stager("perm_ok_stage", { ref: "VARCHAR" });
    /**
     * Sites read incrementally: their site/library permissions are fresh, and of their items only these were
     * re-checked (drive_ref + item_ref) or whole drives were (item_ref NULL). Other items keep previous data.
     */
    const partStage = db.stager("perm_part_stage", { site_ref: "VARCHAR", drive_ref: "VARCHAR", item_ref: "VARCHAR" });
    const gStage = db.stager("g_stage", { site_ref: "VARCHAR", securable_ref: "VARCHAR", principal_ref: "VARCHAR", role: "VARCHAR" });
    const lStage = db.stager("l_stage", { site_ref: "VARCHAR", securable_ref: "VARCHAR", scope: "VARCHAR", link_type: "VARCHAR", created_by: "VARCHAR", created_at: "TIMESTAMP", expires_at: "TIMESTAMP", has_password: "BOOLEAN", recipient_count: "INTEGER" });
    for (const s of [pStage, mStage, sStage, dStage, iStage, secStage, gStage, lStage, okStage, partStage]) await s.create();

    // ---------------- directory ----------------
    this.progress.phase = "principals";
    await this.report(true);
    for await (const p of this.o.source.principals()) {
      await pStage.add({ ref: p.ref, kind: p.kind, entra_id: p.entraId, login_name: p.loginName, upn: p.upn, display_name: p.displayName, email: p.email, is_external: p.isExternal, account_enabled: p.accountEnabled, last_sign_in: p.lastSignIn, site_ref: p.siteRef, prio: 1 });
    }
    for await (const m of this.o.source.memberships()) await mStage.add({ group_ref: m.groupRef, member_ref: m.memberRef, is_owner: m.isOwner, source: "directory" });

    // ---------------- sites + drives ----------------
    this.progress.phase = "sites";
    await this.report(true);
    const sites: SourceSite[] = [];
    for await (const s of this.o.source.sites(this.o.scope)) sites.push(s);
    this.progress.sitesTotal = sites.length;
    const stageSite = (s: SourceSite, status?: string) =>
      sStage.add({ ref: s.ref, url: s.url, title: s.title, kind: s.kind, template: s.template, owner_ref: s.ownerRef, group_id: s.groupId, is_teams: s.isTeams, sensitivity: s.sensitivity, sharing_cap: s.sharingCap, lock_state: s.lockState, created_at: s.createdAt, last_activity: s.lastActivity, storage_used: s.storageUsed, storage_quota: s.storageQuota, status: status ?? s.status ?? "ok" });

    const driveStates: DriveState[] = [];
    const partialScope = this.o.scope.kind !== "all";
    let seq = 0;
    const scanContent = this.o.depth.includes("content");
    const scanPerms = this.o.depth.includes("permissions") && !!this.o.source.permissions;
    // Incremental permissions: an incremental scan over a snapshot that had permissions only re-checks items
    // whose sharing changed (Graph's delta flags them) or that had unique permissions and changed in any way.
    // A full scan re-checks every item; run one now and then as a safety net.
    const incPerms = scanPerms && scanContent && this.o.mode === "incremental" && hadPrevious && this.prevHadPerms;
    const prevUnique = new Map<string, Set<string>>();
    if (incPerms) {
      for (const r of await db.rows<{ d: string; i: string }>(`
        SELECT d.graph_id d, i.graph_id i FROM prev_securable s JOIN prev_item i ON i.item_key = s.item_key JOIN prev_drive d ON d.drive_key = i.drive_key
        WHERE s.kind = 'item'`)) {
        let set = prevUnique.get(r.d);
        if (!set) prevUnique.set(r.d, (set = new Set()));
        set.add(r.i);
      }
    }

    const processSite = async (site: SourceSite) => {
      let drives: SourceDrive[] = [];
      try {
        drives = site.status === "access_denied" || site.status === "locked" ? [] : await this.o.source.drives(site);
      } catch (e) {
        this.progress.errors++;
        this.log.warn("drives failed", { site: site.url, err: e });
        await stageSite(site, "error");
        this.progress.sitesDone++; // failed sites are still done, or the progress line never reaches the total
        await this.report();
        return;
      }
      await stageSite(site); // after drives(): sources may fill in storage figures from drive quotas
      this.progress.drivesTotal += drives.length;
      const plan: PermissionPlan = { onlyItems: new Map() };
      for (const d of drives) {
        let listed = "carried";
        const recheck: string[] = [];
        const wasUnique = prevUnique.get(d.ref);
        if (scanContent) {
          try {
            const prevState = this.o.mode === "incremental" && hadPrevious ? await this.o.meta.getDriveState(d.ref) : null;
            const known = prevState?.deltaLink ? await this.driveInPrevious(d.ref) : false;
            const listing = await this.o.source.items(d, known ? prevState!.deltaLink : undefined);
            for await (const page of listing.pages) {
              for (const it of page) {
                await iStage.add({ seq: seq++, drive_ref: d.ref, ref: it.ref, parent_ref: it.parentRef, is_root: !!it.isRoot, name: it.name, is_folder: it.isFolder, size: it.size ?? 0, created_at: it.createdAt, modified_at: it.modifiedAt, created_by: it.createdBy?.ref, modified_by: it.modifiedBy?.ref, hash: it.hash, deleted: !!it.deleted });
                if (incPerms && !it.deleted && !it.isRoot && (it.sharingChanged || wasUnique?.has(it.ref))) recheck.push(it.ref);
                for (const u of [it.createdBy, it.modifiedBy]) {
                  if (u?.ref) await pStage.add({ ref: u.ref, kind: "user", entra_id: u.ref, display_name: u.displayName, email: u.email, is_external: false, prio: 9 });
                }
              }
              this.progress.items += page.length;
              await this.report();
            }
            listed = listing.reset ? "reset" : "delta";
            // Past a couple of thousand changes, paging the whole library (5,000 per call) is cheaper.
            if (incPerms && !listing.reset && recheck.length <= RECHECK_LIMIT) plan.onlyItems.set(d.ref, [...new Set(recheck)]);
            driveStates.push({ driveGraphId: d.ref, siteGraphId: site.ref, deltaLink: listing.deltaLink(), lastScan: new Date().toISOString(), ...(listing.reset ? { lastFullScan: new Date().toISOString() } : {}) });
          } catch (e) {
            this.progress.errors++;
            listed = "carried"; // keep previous items for this drive
            this.log.warn("items failed; keeping previous items", { drive: d.ref, err: e });
          }
        }
        await dStage.add({ ref: d.ref, site_ref: site.ref, name: d.name, drive_type: d.driveType, web_url: d.webUrl, quota_used: d.quotaUsed, listed });
        this.progress.drivesDone++;
      }
      if (scanPerms && site.status !== "locked" && site.status !== "access_denied") {
        try {
          const perms = await this.o.source.permissions!(site, drives, incPerms ? plan : undefined);
          await this.stagePermissions(site, perms, { pStage, mStage, secStage, gStage, lStage });
          if (perms.checked) {
            await partStage.add({ site_ref: site.ref });
            for (const dr of perms.checked.fullDrives) await partStage.add({ site_ref: site.ref, drive_ref: dr });
            for (const x of perms.checked.items) await partStage.add({ site_ref: site.ref, drive_ref: x.driveRef, item_ref: x.itemRef });
            this.permStats.drivesFull += perms.checked.fullDrives.length;
            this.permStats.itemsChecked += perms.checked.items.length;
          } else this.permStats.drivesFull += drives.length;
          await okStage.add({ ref: site.ref });
        } catch (e) {
          this.progress.errors++;
          this.log.warn("permissions failed; keeping previous permissions for this site", { site: site.url, err: e });
        }
      }
      this.progress.sitesDone++;
      await this.report();
    };

    this.progress.phase = scanContent ? "content" : "structure";
    await runPool(sites, this.o.concurrency ?? 4, processSite);
    if (scanPerms) this.log.info("permissions read", { incremental: incPerms, drivesCheckedInFull: this.permStats.drivesFull, itemsRechecked: this.permStats.itemsChecked });
    for (const s of [pStage, mStage, sStage, dStage, iStage, secStage, gStage, lStage, okStage, partStage]) await s.flush();

    // ---------------- merge into final tables ----------------
    this.progress.phase = "building snapshot";
    await this.report(true);
    await this.buildSites(partialScope, sites.filter((s) => s.subsitesUnread).map((s) => s.ref));
    await this.buildDrives(partialScope);
    await this.buildItems();
    await this.buildPrincipals();
    await this.buildPermissions();
    await this.rollups();
    await this.aggregates();

    // ---------------- export ----------------
    this.progress.phase = "writing parquet";
    await this.report(true);
    const files = await this.exportParquet();
    await this.writeTrends();
    const changes = hadPrevious ? await this.writeChanges() : null;
    const c = await db.one<{ sites: number; drives: number; items: number; files: number; folders: number; bytes: number; principals: number; securables: number; grants: number; links: number; denied: number; locked: number }>(`
      SELECT (SELECT count(*) FROM site) sites, (SELECT count(*) FROM drive) drives, (SELECT count(*) FROM item) items,
        (SELECT count(*) FROM item WHERE NOT is_folder) files, (SELECT count(*) FROM item WHERE is_folder AND parent_key IS NOT NULL) folders,
        (SELECT coalesce(sum(size),0) FROM item WHERE NOT is_folder) bytes, (SELECT count(*) FROM principal) principals,
        (SELECT count(*) FROM securable) securables, (SELECT count(*) FROM perm_grant) grants, (SELECT count(*) FROM sharing_link) links,
        (SELECT count(*) FROM site WHERE scan_status = 'access_denied') denied,
        (SELECT count(*) FROM site WHERE scan_status = 'locked') locked`);
    Object.assign(this.stats, { sites: c.sites, drives: c.drives, items: c.items, files: c.files, folders: c.folders, fileBytes: c.bytes, principals: c.principals, securables: c.securables, grants: c.grants, links: c.links, errors: this.progress.errors, sitesVisible: c.sites, sitesAccessDenied: c.denied, sitesLocked: c.locked });

    const d = this.o.source.describe();
    const manifest = snapshotManifestSchema.parse({
      scanId: this.o.scanId,
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      depth: this.o.depth,
      asOf: this.asOf.toISOString(),
      staleDays: this.settings.staleDays,
      coverage: { authMode: d.authMode, identity: d.identity, sitesVisible: c.sites, sitesAccessDenied: c.denied, sitesLocked: c.locked, partial: d.authMode === "delegated" || c.denied > 0 },
      files,
    });
    return { manifest, stats: this.stats, driveStates, changes };
  }

  // -----------------------------------------------------------------------------------

  private prevDir(): string {
    return join(this.db.dir, "prev");
  }

  /** Load the current snapshot (if any) as tables named prev_<table>; else create them empty. */
  private async loadPrevious(): Promise<boolean> {
    const cur = await this.o.meta.getState("current_scan_id");
    let loaded = false;
    if (cur) {
      const text = await this.o.blobs.getText(snapshotPaths.manifest(cur.value));
      if (text) {
        const manifest = snapshotManifestSchema.parse(JSON.parse(text));
        const prevDemo = manifest.coverage.authMode === "synthetic";
        const nowDemo = this.o.source.describe().authMode === "synthetic";
        if (!prevDemo && nowDemo)
          throw new SodaError(
            "CONFLICT",
            `This SODA data folder holds a snapshot of a real tenant (${manifest.coverage.identity}). Refusing to replace it with demo data: use a separate SODA_HOME for demo scans.`,
          );
        if (prevDemo && !nowDemo) {
          this.log.warn("current snapshot is demo data; starting fresh for the real tenant");
          this.freshHistory = true;
        } else if (manifest.schemaVersion === SNAPSHOT_SCHEMA_VERSION) {
          mkdirSync(this.prevDir(), { recursive: true });
          for (const f of manifest.files) await this.o.blobs.getToFile(`${snapshotPaths.snapshotDir(cur.value)}/${f.path}`, join(this.prevDir(), f.path));
          loaded = true;
          this.prevManifest = manifest;
          this.prevHadPerms = manifest.depth.includes("permissions");
        } else {
          this.log.warn("previous snapshot has an older schema; doing a full rebuild", { version: manifest.schemaVersion });
        }
      }
    }
    for (const t of snapshotTables) {
      const file = join(this.prevDir(), `${t.name}.parquet`);
      if (loaded && existsSync(file)) await this.db.exec(`CREATE TABLE prev_${t.name} AS SELECT * FROM read_parquet('${file}')`);
      else await this.db.exec(`CREATE TABLE prev_${t.name} (${stripComments(t.columns)})`);
    }
    return loaded;
  }

  private async driveInPrevious(driveRef: string): Promise<boolean> {
    const r = await this.db.one<{ n: number }>(`SELECT count(*) n FROM prev_drive WHERE graph_id = $ref`, { ref: driveRef });
    return r.n > 0;
  }

  private async stagePermissions(
    site: SourceSite,
    perms: SourcePermissions,
    s: { pStage: ReturnType<WorkDb["stager"]>; mStage: ReturnType<WorkDb["stager"]>; secStage: ReturnType<WorkDb["stager"]>; gStage: ReturnType<WorkDb["stager"]>; lStage: ReturnType<WorkDb["stager"]> },
  ) {
    for (const p of perms.principals) await s.pStage.add({ ref: p.ref, kind: p.kind, entra_id: p.entraId, login_name: p.loginName, upn: p.upn, display_name: p.displayName, email: p.email, is_external: p.isExternal, account_enabled: p.accountEnabled, last_sign_in: p.lastSignIn, site_ref: p.siteRef, prio: 2 });
    for (const m of perms.memberships) await s.mStage.add({ group_ref: m.groupRef, member_ref: m.memberRef, is_owner: m.isOwner, source: "sharepoint" });
    for (const x of perms.securables) await s.secStage.add({ site_ref: site.ref, ref: x.ref, kind: x.kind, drive_ref: x.driveRef, item_ref: x.itemRef, item_path: x.itemPath, url: x.url });
    for (const g of perms.grants) await s.gStage.add({ site_ref: site.ref, securable_ref: g.securableRef, principal_ref: g.principalRef, role: g.role });
    for (const l of perms.links) await s.lStage.add({ site_ref: site.ref, securable_ref: l.securableRef, scope: l.scope, link_type: l.type, created_by: l.createdByRef, created_at: l.createdAt, expires_at: l.expiresAt, has_password: l.hasPassword, recipient_count: l.recipientCount });
  }

  private async buildSites(partialScope: boolean, subsitesUnread: string[]) {
    const db = this.db;
    const unread = db.stager("subsites_unread", { ref: "VARCHAR" });
    await unread.create();
    for (const ref of subsitesUnread) await unread.add({ ref });
    await unread.flush();
    // Latest row per site ref (error rows may be added after the first)
    await db.exec(`CREATE TABLE s_latest AS SELECT * FROM s_stage QUALIFY row_number() OVER (PARTITION BY ref ORDER BY (status = 'error') DESC) = 1`);
    // Out-of-scope sites are carried forward on partial-scope scans, and so are known subsites when they couldn't be listed
    const carry = partialScope ? "true" : `p.kind = 'subsite' AND ${siteCollectionSql("p.graph_id")} IN (SELECT ${siteCollectionSql("ref")} FROM subsites_unread)`;
    await db.exec(`
      CREATE TABLE site_base AS
      SELECT ref, url, title, kind, template, owner_ref, group_id, is_teams, sensitivity, sharing_cap, lock_state, created_at, last_activity, storage_used, storage_quota, status, false AS carried FROM s_latest
      UNION ALL SELECT p.graph_id, p.url, p.title, p.kind, p.template, pp.ref, p.group_id, p.is_teams, p.sensitivity, p.sharing_cap, p.lock_state, p.created_at, p.last_activity, p.storage_used, p.storage_quota, p.scan_status, true FROM prev_site p LEFT JOIN prev_principal pp ON pp.principal_key = p.owner_principal WHERE p.graph_id NOT IN (SELECT ref FROM s_latest) AND ${carry}`);
    await db.exec(`
      CREATE TABLE site_keys AS
      SELECT b.ref, coalesce(p.site_key, (SELECT coalesce(max(site_key), 0) FROM prev_site) + row_number() OVER (PARTITION BY p.site_key IS NULL ORDER BY b.ref))::INTEGER AS site_key
      FROM site_base b LEFT JOIN prev_site p ON p.graph_id = b.ref`);
  }

  private async buildDrives(partialScope: boolean) {
    const db = this.db;
    await db.exec(`
      CREATE TABLE drive_base AS
      SELECT d.ref, d.site_ref, d.name, d.drive_type, d.web_url, d.quota_used, d.listed FROM d_stage d
      UNION ALL
      -- drives of sites that errored or were out of scope keep their previous state
      SELECT pd.graph_id, ps.graph_id, pd.name, pd.drive_type, pd.web_url, pd.quota_used, 'carried'
      FROM prev_drive pd JOIN prev_site ps ON ps.site_key = pd.site_key
      WHERE pd.graph_id NOT IN (SELECT ref FROM d_stage)
        AND ps.graph_id IN (SELECT ref FROM site_base WHERE carried OR status = 'error')`);
    await db.exec(`
      CREATE TABLE drive_keys AS
      SELECT b.ref, coalesce(p.drive_key, (SELECT coalesce(max(drive_key), 0) FROM prev_drive) + row_number() OVER (PARTITION BY p.drive_key IS NULL ORDER BY b.ref))::INTEGER AS drive_key
      FROM drive_base b LEFT JOIN prev_drive p ON p.graph_id = b.ref`);
    void partialScope;
  }

  private async buildItems() {
    const db = this.db;
    // Previous items in "ref space"
    await db.exec(`
      CREATE TABLE prev_cur AS
      SELECT d.graph_id AS drive_ref, i.graph_id AS ref, par.graph_id AS parent_ref, (i.parent_key IS NULL) AS is_root,
             i.name, i.is_folder, CASE WHEN i.is_folder THEN 0 ELSE i.size END AS size, i.created_at, i.modified_at,
             pc.ref AS created_by, pm.ref AS modified_by, i.quick_xor_hash AS hash, i.item_key, i.first_seen_scan
      FROM prev_item i
      JOIN prev_drive d ON d.drive_key = i.drive_key
      LEFT JOIN prev_item par ON par.item_key = i.parent_key
      LEFT JOIN prev_principal pc ON pc.principal_key = i.created_by
      LEFT JOIN prev_principal pm ON pm.principal_key = i.modified_by`);
    await db.exec(`CREATE TABLE stage_latest AS SELECT * FROM i_stage QUALIFY row_number() OVER (PARTITION BY drive_ref, ref ORDER BY seq DESC) = 1`);
    await db.exec(`
      CREATE TABLE cur AS
      -- unchanged items of delta-scanned drives, and all items of carried drives
      SELECT p.drive_ref, p.ref, p.parent_ref, p.is_root, p.name, p.is_folder, p.size, p.created_at, p.modified_at, p.created_by, p.modified_by, p.hash, p.item_key, p.first_seen_scan
      FROM prev_cur p JOIN drive_base d ON d.ref = p.drive_ref
      WHERE d.listed = 'carried'
         OR (d.listed = 'delta' AND NOT EXISTS (SELECT 1 FROM stage_latest s WHERE s.drive_ref = p.drive_ref AND s.ref = p.ref))
      UNION ALL
      SELECT s.drive_ref, s.ref, s.parent_ref, s.is_root, s.name, s.is_folder, s.size, s.created_at, s.modified_at, s.created_by, s.modified_by, s.hash, p.item_key, coalesce(p.first_seen_scan, $scanId)
      FROM stage_latest s JOIN drive_base d ON d.ref = s.drive_ref AND d.listed IN ('reset', 'delta')
      LEFT JOIN prev_cur p ON p.drive_ref = s.drive_ref AND p.ref = s.ref
      WHERE NOT s.deleted`, { scanId: this.o.scanId });
    await db.exec(`
      CREATE TABLE cur_keyed AS
      SELECT * EXCLUDE (item_key),
        coalesce(item_key, (SELECT coalesce(max(item_key), 0) FROM prev_item) + row_number() OVER (PARTITION BY item_key IS NULL ORDER BY drive_ref, ref))::BIGINT AS item_key
      FROM cur`);
    // Resolve parent keys and paths (recursive from roots). Orphans hang off "/".
    await db.exec(`
      CREATE TABLE linked AS
      SELECT c.*, p.item_key AS parent_key
      FROM cur_keyed c LEFT JOIN cur_keyed p ON p.drive_ref = c.drive_ref AND p.ref = c.parent_ref AND NOT c.is_root`);
    await db.exec(`
      CREATE TABLE paths AS
      WITH RECURSIVE t(item_key, path, depth) AS (
        SELECT item_key, '', 0 FROM linked WHERE is_root
        UNION ALL
        SELECT c.item_key, t.path || '/' || c.name, t.depth + 1 FROM linked c JOIN t ON c.parent_key = t.item_key
      ) SELECT * FROM t`);
    await db.exec(`
      CREATE TABLE item AS
      SELECT l.item_key, dk.drive_key, sk.site_key,
             CASE WHEN l.is_root THEN NULL ELSE coalesce(l.parent_key, r.item_key) END AS parent_key,
             l.ref AS graph_id, l.name, lower(l.name) AS name_lc,
             CASE WHEN l.is_folder OR position('.' IN l.name) = 0 THEN NULL ELSE lower(regexp_extract(l.name, '\\.([^.]+)$', 1)) END AS ext,
             l.is_folder, coalesce(pt.depth, 1)::SMALLINT AS depth, coalesce(pt.path, '/' || l.name) AS path,
             coalesce(l.size, 0)::BIGINT AS size, l.created_at, l.modified_at,
             NULL::INTEGER AS created_by, NULL::INTEGER AS modified_by, l.created_by AS created_by_ref, l.modified_by AS modified_by_ref,
             NULL::BIGINT AS total_files, NULL::BIGINT AS total_bytes, false AS has_unique_perms, 0::TINYINT AS share_scope,
             l.hash AS quick_xor_hash, l.first_seen_scan
      FROM linked l
      JOIN drive_keys dk ON dk.ref = l.drive_ref
      JOIN drive_base db ON db.ref = l.drive_ref
      JOIN site_keys sk ON sk.ref = db.site_ref
      LEFT JOIN paths pt ON pt.item_key = l.item_key
      LEFT JOIN (SELECT drive_ref, min(item_key) AS item_key FROM linked WHERE is_root GROUP BY 1) r ON r.drive_ref = l.drive_ref`);
  }

  private async buildPrincipals() {
    const db = this.db;
    // Sites whose permissions weren't read this scan (not requested, failed, partial scope): keep their previous data.
    await db.exec(`CREATE TABLE carry_sites AS SELECT site_key FROM site_keys WHERE ref NOT IN (SELECT ref FROM perm_ok_stage)`);
    // Sites read incrementally keep previous item securables, except items (or whole drives) re-checked now.
    await db.exec(`CREATE TABLE part_sites AS SELECT DISTINCT sk.site_key FROM perm_part_stage p JOIN site_keys sk ON sk.ref = p.site_ref`);
    await db.exec(`
      CREATE TABLE rechecked AS
      SELECT DISTINCT i.item_key FROM perm_part_stage p JOIN drive_keys dk ON dk.ref = p.drive_ref JOIN item i ON i.drive_key = dk.drive_key AND i.graph_id = p.item_ref
      WHERE p.item_ref IS NOT NULL
      UNION SELECT DISTINCT i.item_key FROM perm_part_stage p JOIN drive_keys dk ON dk.ref = p.drive_ref JOIN item i ON i.drive_key = dk.drive_key
      WHERE p.drive_ref IS NOT NULL AND p.item_ref IS NULL`);
    await db.exec(`
      CREATE TABLE carry_sec AS
      SELECT s.securable_key FROM prev_securable s
      WHERE (s.site_key IN (SELECT site_key FROM carry_sites) AND (s.item_key IS NULL OR s.item_key IN (SELECT item_key FROM item)))
         OR (s.kind = 'item' AND s.site_key IN (SELECT site_key FROM part_sites)
             AND s.item_key IN (SELECT item_key FROM item) AND s.item_key NOT IN (SELECT item_key FROM rechecked))`);
    await db.exec(`
      INSERT INTO p_stage SELECT p.ref, p.kind, p.entra_id, p.login_name, p.upn, p.display_name, p.email, p.is_external, p.account_enabled, p.last_sign_in,
             (SELECT sk.ref FROM site_keys sk WHERE sk.site_key = p.site_key), 15
      FROM prev_principal p WHERE p.principal_key IN (
        SELECT g.principal_key FROM prev_perm_grant g WHERE g.securable_key IN (SELECT securable_key FROM carry_sec)
        UNION SELECT l.created_by FROM prev_sharing_link l WHERE l.securable_key IN (SELECT securable_key FROM carry_sec)
        UNION SELECT m.member_key FROM prev_membership m JOIN prev_principal g ON g.principal_key = m.group_key
              WHERE g.kind = 'sp_group' AND g.site_key IN (SELECT site_key FROM carry_sites))`);
    // Keep principals referenced by carried items even if the directory no longer lists them.
    await db.exec(`
      INSERT INTO p_stage SELECT p.ref, p.kind, p.entra_id, p.login_name, p.upn, p.display_name, p.email, p.is_external, p.account_enabled, p.last_sign_in, NULL, 10
      FROM prev_principal p WHERE p.ref IN (SELECT created_by_ref FROM item UNION SELECT modified_by_ref FROM item)`);
    // Grants/links may reference principals no source listed.
    await db.exec(`
      INSERT INTO p_stage SELECT DISTINCT principal_ref, 'unknown', NULL, principal_ref, NULL, principal_ref, NULL, false, NULL, NULL, NULL, 20 FROM g_stage
      UNION SELECT DISTINCT created_by, 'unknown', NULL, created_by, NULL, created_by, NULL, false, NULL, NULL, NULL, 20 FROM l_stage WHERE created_by IS NOT NULL
      UNION SELECT DISTINCT owner_ref, 'user', owner_ref, NULL, NULL, NULL, NULL, false, NULL, NULL, NULL, 20 FROM site_base WHERE owner_ref IS NOT NULL`);
    await db.exec(`CREATE TABLE p_latest AS SELECT * FROM p_stage WHERE ref IS NOT NULL QUALIFY row_number() OVER (PARTITION BY ref ORDER BY prio) = 1`);
    await db.exec(`
      CREATE TABLE principal AS
      SELECT coalesce(pp.principal_key, (SELECT coalesce(max(principal_key), 0) FROM prev_principal) + row_number() OVER (PARTITION BY pp.principal_key IS NULL ORDER BY s.ref))::INTEGER AS principal_key,
             s.ref, s.kind, s.entra_id, s.login_name, s.upn, s.display_name, s.email,
             coalesce(s.is_external, false) OR coalesce(s.upn LIKE '%#EXT#%', false) AS is_external,
             s.account_enabled, s.last_sign_in, sk.site_key
      FROM p_latest s LEFT JOIN prev_principal pp ON pp.ref = s.ref LEFT JOIN site_keys sk ON sk.ref = s.site_ref`);
    await db.exec(`
      UPDATE item SET created_by = p.principal_key FROM principal p WHERE p.ref = item.created_by_ref`);
    await db.exec(`
      UPDATE item SET modified_by = p.principal_key FROM principal p WHERE p.ref = item.modified_by_ref`);
    await db.exec(`ALTER TABLE item DROP COLUMN created_by_ref`);
    await db.exec(`ALTER TABLE item DROP COLUMN modified_by_ref`);
  }

  private async buildPermissions() {
    const db = this.db;
    // Directory memberships always refresh. SharePoint-group memberships come from this scan, or are carried for sites not re-read.
    await db.exec(`
      CREATE TABLE membership AS
      SELECT group_key, member_key, bool_or(is_owner) AS is_owner FROM (
        SELECT g.principal_key AS group_key, m.principal_key AS member_key, s.is_owner
        FROM m_stage s JOIN principal g ON g.ref = s.group_ref JOIN principal m ON m.ref = s.member_ref
        UNION ALL SELECT pm.group_key, pm.member_key, pm.is_owner FROM prev_membership pm
          JOIN principal g ON g.principal_key = pm.group_key AND g.kind = 'sp_group' AND g.site_key IN (SELECT site_key FROM carry_sites)
          JOIN principal m ON m.principal_key = pm.member_key
      ) GROUP BY 1, 2`);
    await db.exec(`
      CREATE TABLE closure AS
      WITH RECURSIVE c(group_key, member_key) AS (
        SELECT group_key, member_key FROM membership
        UNION
        SELECT c.group_key, m.member_key FROM c JOIN membership m ON m.group_key = c.member_key
      ) SELECT * FROM c`);

    // New securables (items matched by Graph ID or by path within the library) plus carried ones, renumbered together.
    // Securable refs are unique across the tenant (site ID, "list:<drive>", "item:<drive>:<id or path>").
    await db.exec(`
      CREATE TABLE sec_all AS
      SELECT 'n' AS src, x.ref AS sref, NULL::BIGINT AS old_key, x.kind, sk.site_key, dk.drive_key,
             coalesce(i1.item_key, i2.item_key) AS item_key, coalesce(x.url, i1.path, i2.path) AS url
      FROM (SELECT DISTINCT * FROM sec_stage) x
      JOIN site_keys sk ON sk.ref = x.site_ref
      LEFT JOIN drive_keys dk ON dk.ref = x.drive_ref
      LEFT JOIN item i1 ON x.item_ref IS NOT NULL AND i1.drive_key = dk.drive_key AND i1.graph_id = x.item_ref
      LEFT JOIN item i2 ON x.item_ref IS NULL AND x.item_path IS NOT NULL AND i2.drive_key = dk.drive_key AND i2.path = x.item_path
      WHERE x.kind <> 'item' OR coalesce(i1.item_key, i2.item_key) IS NOT NULL
      UNION ALL
      SELECT 'p', NULL, s.securable_key, s.kind, s.site_key, s.drive_key, s.item_key, s.url
      FROM prev_securable s
      WHERE s.securable_key IN (SELECT securable_key FROM carry_sec)`);
    await db.exec(`CREATE TABLE sec_keyed AS SELECT row_number() OVER (ORDER BY site_key, src, coalesce(sref, ''), old_key)::BIGINT AS securable_key, * FROM sec_all`);
    await db.exec(`CREATE TABLE securable AS SELECT securable_key, kind, site_key, drive_key, item_key, url FROM sec_keyed`);
    const rankCase = Object.entries(roleRanks).map(([r, n]) => `WHEN '${r.replaceAll("'", "''")}' THEN ${n}`).join(" ");
    await db.exec(`
      CREATE TABLE perm_grant AS
      SELECT DISTINCT s.securable_key, p.principal_key, g.role, (CASE g.role ${rankCase} ELSE 20 END)::SMALLINT AS role_rank
      FROM g_stage g JOIN principal p ON p.ref = g.principal_ref
      JOIN sec_keyed s ON s.src = 'n' AND s.sref = g.securable_ref
      UNION
      SELECT s.securable_key, g.principal_key, g.role, g.role_rank
      FROM prev_perm_grant g JOIN sec_keyed s ON s.src = 'p' AND s.old_key = g.securable_key
      WHERE g.principal_key IN (SELECT principal_key FROM principal)`);
    await db.exec(`
      CREATE TABLE sharing_link AS
      SELECT row_number() OVER (ORDER BY securable_key, scope, link_type)::BIGINT AS link_key, * FROM (
        SELECT s.securable_key, l.scope, l.link_type, p.principal_key AS created_by, l.created_at, l.expires_at, l.has_password, l.recipient_count
        FROM l_stage l JOIN sec_keyed s ON s.src = 'n' AND s.sref = l.securable_ref
        LEFT JOIN principal p ON p.ref = l.created_by
        UNION ALL
        SELECT s.securable_key, l.scope, l.link_type, l.created_by, l.created_at, l.expires_at, l.has_password, l.recipient_count
        FROM prev_sharing_link l JOIN sec_keyed s ON s.src = 'p' AND s.old_key = l.securable_key)`);
    await db.exec(`UPDATE item SET has_unique_perms = true FROM securable s WHERE s.kind = 'item' AND s.item_key = item.item_key`);
    await db.exec(`
      UPDATE item SET share_scope = x.scope FROM (
        SELECT s.item_key, max(CASE l.scope WHEN 'anonymous' THEN 3 WHEN 'organization' THEN 2 ELSE 1 END)::TINYINT AS scope
        FROM sharing_link l JOIN securable s USING (securable_key) WHERE s.item_key IS NOT NULL GROUP BY 1
      ) x WHERE x.item_key = item.item_key`);
  }

  /** Folder totals, bottom-up by depth. */
  private async rollups() {
    const db = this.db;
    await db.exec(`
      CREATE TABLE tot AS SELECT item_key, parent_key, depth, is_folder,
        CASE WHEN is_folder THEN 0 ELSE 1 END::BIGINT AS files, CASE WHEN is_folder THEN 0 ELSE size END::BIGINT AS bytes FROM item`);
    const { maxDepth } = await db.one<{ maxDepth: number | null }>(`SELECT max(depth) AS "maxDepth" FROM item`);
    for (let d = maxDepth ?? 0; d >= 1; d--) {
      await db.exec(
        `UPDATE tot SET files = tot.files + s.f, bytes = tot.bytes + s.b
         FROM (SELECT parent_key, sum(files) f, sum(bytes) b FROM tot WHERE depth = $d AND parent_key IS NOT NULL GROUP BY parent_key) s
         WHERE tot.item_key = s.parent_key`,
        { d },
      );
    }
    await db.exec(`
      UPDATE item SET total_files = t.files, total_bytes = t.bytes, size = t.bytes
      FROM tot t WHERE t.item_key = item.item_key AND item.is_folder`);
  }

  private async aggregates() {
    const db = this.db;
    const bucketCase = (value: (b: (typeof ageBuckets)[number], n: number) => string) =>
      ageBuckets.map((b, n) => (b.days === null ? `ELSE ${value(b, n)}` : `WHEN modified_at >= $asOf::TIMESTAMP - INTERVAL ${b.days} DAY THEN ${value(b, n)}`)).join(" ");
    const asOf = this.asOf.toISOString();
    const stale = new Date(this.asOf.getTime() - this.settings.staleDays * 86_400_000).toISOString();
    await db.exec(`
      CREATE TABLE drive AS
      SELECT dk.drive_key, sk.site_key, b.ref AS graph_id, b.name, b.drive_type, b.web_url,
             (SELECT item_key FROM item r WHERE r.drive_key = dk.drive_key AND r.parent_key IS NULL ORDER BY r.depth LIMIT 1) AS root_key,
             coalesce(f.files, 0) AS file_count, coalesce(f.folders, 0) AS folder_count, coalesce(f.bytes, 0) AS file_bytes, b.quota_used
      FROM drive_base b JOIN drive_keys dk ON dk.ref = b.ref JOIN site_keys sk ON sk.ref = b.site_ref
      LEFT JOIN (SELECT drive_key, count(*) FILTER (WHERE NOT is_folder) files, count(*) FILTER (WHERE is_folder AND parent_key IS NOT NULL) folders,
                        sum(size) FILTER (WHERE NOT is_folder) bytes FROM item GROUP BY 1) f ON f.drive_key = dk.drive_key`);
    await db.exec(
      `
      CREATE TABLE site AS
      WITH f AS (
        SELECT site_key, count(*) FILTER (WHERE NOT is_folder) files, count(*) FILTER (WHERE is_folder AND parent_key IS NOT NULL) folders,
               coalesce(sum(size) FILTER (WHERE NOT is_folder), 0) bytes,
               count(*) FILTER (WHERE NOT is_folder AND modified_at < $stale::TIMESTAMP) stale_files,
               coalesce(sum(size) FILTER (WHERE NOT is_folder AND modified_at < $stale::TIMESTAMP), 0) stale_bytes,
               max(modified_at) last_modified
        FROM item GROUP BY 1),
      sec AS (SELECT site_key, count(*) FILTER (WHERE kind <> 'site') upo FROM securable GROUP BY 1),
      lk AS (SELECT s.site_key, count(*) FILTER (WHERE l.scope = 'anonymous') anyone, count(*) FILTER (WHERE l.scope = 'organization') org
             FROM sharing_link l JOIN securable s USING (securable_key) GROUP BY 1),
      eff AS (SELECT s.site_key, g.principal_key FROM perm_grant g JOIN securable s USING (securable_key)
              UNION SELECT s.site_key, c.member_key FROM perm_grant g JOIN securable s USING (securable_key) JOIN closure c ON c.group_key = g.principal_key),
      ext AS (SELECT e.site_key, count(DISTINCT e.principal_key) n FROM eff e JOIN principal p USING (principal_key) WHERE p.is_external GROUP BY 1),
      own AS (
        SELECT x.site_key, count(DISTINCT x.pk) n FROM (
          SELECT s.site_key, coalesce(c.member_key, g.principal_key) pk FROM perm_grant g JOIN securable s USING (securable_key)
            LEFT JOIN closure c ON c.group_key = g.principal_key WHERE s.kind = 'site' AND g.role_rank >= 100
          UNION ALL SELECT sk.site_key, m.member_key FROM site_base b JOIN site_keys sk ON sk.ref = b.ref
            JOIN principal gp ON gp.ref = b.group_id JOIN membership m ON m.group_key = gp.principal_key AND m.is_owner
          UNION ALL SELECT sk.site_key, op.principal_key FROM site_base b JOIN site_keys sk ON sk.ref = b.ref JOIN principal op ON op.ref = b.owner_ref
        ) x JOIN principal p ON p.principal_key = x.pk WHERE p.kind IN ('user', 'guest') GROUP BY 1)
      SELECT sk.site_key, b.ref AS graph_id, b.url, b.title, b.kind, b.template, op.principal_key AS owner_principal, b.group_id, b.is_teams,
             b.sensitivity, b.sharing_cap, b.lock_state, b.created_at,
             greatest(coalesce(b.last_activity, f.last_modified), coalesce(f.last_modified, b.last_activity)) AS last_activity,
             coalesce(b.storage_used, f.bytes, 0) AS storage_used, b.storage_quota,
             (SELECT count(*) FROM drive d WHERE d.site_key = sk.site_key)::INTEGER AS drive_count,
             coalesce(f.files, 0) AS file_count, coalesce(f.folders, 0) AS folder_count, coalesce(f.bytes, 0) AS file_bytes,
             coalesce(f.stale_files, 0) AS stale_files, coalesce(f.stale_bytes, 0) AS stale_bytes,
             coalesce(sec.upo, 0)::INTEGER AS unique_perm_objects, coalesce(lk.anyone, 0)::INTEGER AS anyone_links, coalesce(lk.org, 0)::INTEGER AS org_links,
             coalesce(ext.n, 0)::INTEGER AS external_principals, coalesce(own.n, 0)::INTEGER AS owner_count,
             CASE WHEN b.status = 'error' THEN 'error' WHEN b.status = 'access_denied' THEN 'access_denied' WHEN b.status = 'locked' THEN 'locked' ELSE 'ok' END AS scan_status
      FROM site_base b JOIN site_keys sk ON sk.ref = b.ref
      LEFT JOIN principal op ON op.ref = b.owner_ref
      LEFT JOIN f ON f.site_key = sk.site_key LEFT JOIN sec ON sec.site_key = sk.site_key LEFT JOIN lk ON lk.site_key = sk.site_key
      LEFT JOIN ext ON ext.site_key = sk.site_key LEFT JOIN own ON own.site_key = sk.site_key`,
      { stale },
    );
    await db.exec(`
      CREATE TABLE agg_filetype AS
      SELECT site_key, coalesce(ext, '(none)') AS ext, count(*) AS files, sum(size) AS bytes FROM item WHERE NOT is_folder GROUP BY 1, 2`);
    await db.exec(
      `
      CREATE TABLE agg_age AS
      SELECT site_key, bucket, bucket_order::TINYINT AS bucket_order, count(*) AS files, sum(size) AS bytes FROM (
        SELECT site_key, size,
          CASE ${bucketCase((b) => `'${b.label}'`)} END AS bucket,
          CASE ${bucketCase((_, n) => String(n + 1))} END AS bucket_order
        FROM item WHERE NOT is_folder) GROUP BY 1, 2, 3`,
      { asOf },
    );
  }

  private async exportParquet(): Promise<SnapshotManifest["files"]> {
    const out = join(this.db.dir, "out");
    mkdirSync(out, { recursive: true });
    const files: SnapshotManifest["files"] = [];
    for (const t of snapshotTables) {
      const cols = columnSpecs(t.columns)
        .map(([n, ty]) => `CAST(${n} AS ${ty}) AS ${n}`)
        .join(", ");
      const file = join(out, `${t.name}.parquet`);
      await this.db.exec(`COPY (SELECT ${cols} FROM ${t.name} ORDER BY ${t.orderBy}) TO '${file}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 100000)`);
      const { n } = await this.db.one<{ n: number }>(`SELECT count(*) n FROM ${t.name}`);
      files.push({ table: t.name, path: `${t.name}.parquet`, bytes: statSync(file).size, rows: n });
    }
    return files;
  }

  /** What changed since the previous snapshot. A failure here costs the change log, not the scan. */
  private async writeChanges(): Promise<{ file: string; info: ChangeLogInfo } | null> {
    const prev = this.prevManifest;
    if (!prev) return null;
    this.progress.phase = "comparing with the last scan";
    await this.report(true);
    try {
      const dir = join(this.db.dir, "out-changes");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "log.parquet");
      for (const sql of changeLogSql({ permissionsRead: this.has("permissions"), prevAt: prev.asOf ?? prev.createdAt })) await this.db.exec(sql);
      await this.db.exec(changeLogExportSql(file));
      const f = await this.db.one<ChangeFacts>(`SELECT * FROM cl_facts`);
      this.stats.changes = { added: f.added, modified: f.modified, deleted: f.deleted, other: f.other };
      return { file, info: { scanId: this.o.scanId, fromScanId: prev.scanId, fromCreatedAt: prev.createdAt, rows: f.n, permissionsCompared: f.perm_sites > 0, baselineLibraries: f.baseline_drives, baselineSites: f.baseline_sites } };
    } catch (err) {
      this.log.warn("couldn't build the change log; the scan itself is fine", { err });
      return null;
    }
  }

  private async writeTrends() {
    const dir = join(this.db.dir, "out-trends");
    mkdirSync(dir, { recursive: true });
    const prevFile = join(this.db.dir, "prev-trends.parquet");
    let hasPrev = false;
    try {
      if (!this.freshHistory) {
        await this.o.blobs.getToFile(snapshotPaths.trends, prevFile);
        hasPrev = true;
      }
    } catch {
      /* first scan */
    }
    const cols = columnNames(trendsTable.columns).join(", ");
    await this.db.exec(
      `COPY (
        ${hasPrev ? `SELECT ${cols} FROM read_parquet('${prevFile}') WHERE scan_id <> $scanId UNION ALL` : ""}
        SELECT $scanId AS scan_id, $at::TIMESTAMP AS scanned_at, site_key, CASE WHEN kind <> 'subsite' THEN storage_used END AS storage_used, file_count, file_bytes, anyone_links, external_principals FROM site
        ORDER BY ${trendsTable.orderBy}
      ) TO '${join(dir, `${trendsTable.name}.parquet`)}' (FORMAT parquet, COMPRESSION zstd)`,
      { scanId: this.o.scanId, at: this.asOf.toISOString() },
    );
  }
}

function stripComments(columns: string): string {
  return columns.replace(/--[^\n]*/g, "");
}

export function columnSpecs(columns: string): [string, string][] {
  return stripComments(columns)
    .split(",")
    .map((c) => c.trim().split(/\s+/))
    .filter((p) => p[0])
    .map((p) => [p[0]!, p[1]!]);
}

export function columnNames(columns: string): string[] {
  return columnSpecs(columns).map(([n]) => n);
}

/** More changed items than this in one library: page the whole library instead of looking them up one by one. */
const RECHECK_LIMIT = 2000;

async function runPool<T>(items: T[], concurrency: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
