import { setTimeout as sleep } from "node:timers/promises";
import { Cron } from "croner";
import { SodaError, newScanId, scanRequestMessageSchema, type BlobStore, type Logger, type MetaStore, type Scan, type ScanDepth, type ScanLauncher, type ScanMode } from "@soda/core";
import { runScan } from "./engine.ts";
import type { TenantSource } from "./source.ts";

export interface WorkerDeps {
  meta: MetaStore;
  blobs: BlobStore;
  launcher: ScanLauncher;
  source: TenantSource;
  workDir: string;
  logger: Logger;
  asOf?: Date;
  memoryLimit?: string;
}

/**
 * Take one scan request from the queue, validate it strictly, run it.
 * Returns null when the queue is empty. Invalid or unknown requests are rejected and audited.
 */
export async function processNextRequest(d: WorkerDeps): Promise<Scan | null> {
  const msg = await d.launcher.receive();
  if (!msg) return null;
  // Dequeue first: a failed run is visible on the scan record and can be re-requested.
  await msg.ack();
  const parsed = scanRequestMessageSchema.safeParse(msg.message);
  if (!parsed.success) {
    d.logger.warn("rejected invalid scan request", { issues: parsed.error.issues.slice(0, 5) });
    await d.meta.appendAudit({ at: new Date().toISOString(), actor: "scanner", via: "queue", action: "scan.request.rejected", details: { reason: "invalid message" } });
    return null;
  }
  const req = parsed.data;
  const queued = await d.meta.getScan(req.scanId);
  if (!queued || queued.status !== "queued" || queued.requestedBy !== req.requestedBy) {
    d.logger.warn("rejected scan request with no matching queued scan", { scanId: req.scanId });
    await d.meta.appendAudit({ at: new Date().toISOString(), actor: "scanner", via: "queue", action: "scan.request.rejected", target: req.scanId, details: { reason: "no matching queued scan" } });
    return null;
  }
  return runScan({
    scanId: req.scanId,
    depth: req.depth,
    mode: req.mode,
    scope: req.scope,
    trigger: "queue",
    requestedBy: req.requestedBy,
    source: d.source,
    meta: d.meta,
    blobs: d.blobs,
    workDir: d.workDir,
    logger: d.logger,
    asOf: d.asOf,
    memoryLimit: d.memoryLimit,
  });
}

export interface ScanSchedule {
  name: string;
  /** Cron expression, e.g. "0 2 * * *". */
  cron: string;
  depth: ScanDepth[];
  mode: ScanMode;
}

/**
 * Long-running scanner for laptops, servers and single containers: takes queued requests ("Scan now")
 * and runs scheduled scans, one at a time. A scan that came due while the computer slept or another
 * scan ran starts as soon as possible, once.
 */
export async function runWorker(d: WorkerDeps & { schedules?: ScanSchedule[]; timezone?: string; pollSeconds: number; signal?: AbortSignal }): Promise<void> {
  const plan = (d.schedules ?? []).map((s) => {
    let cron: Cron;
    try {
      cron = new Cron(s.cron, { timezone: d.timezone, paused: true });
      cron.nextRun(); // also rejects an unknown time zone
    } catch (e) {
      throw new SodaError("VALIDATION", `Bad schedule for ${s.name} scans ('${s.cron}'${d.timezone ? `, ${d.timezone}` : ""}): ${e instanceof Error ? e.message : String(e)}`);
    }
    return { ...s, cron, due: cron.nextRun() };
  });
  for (const p of plan) d.logger.info("scan scheduled", { schedule: p.name, cron: p.cron.getPattern(), next: p.due?.toISOString() });

  while (!d.signal?.aborted) {
    let busy = false;
    try {
      const now = new Date();
      const p = plan.find((x) => x.due && x.due <= now);
      if (p) {
        p.due = p.cron.nextRun(now);
        busy = true;
        const scan = await runScan({ ...d, scanId: newScanId(), depth: p.depth, mode: p.mode, scope: { kind: "all" }, trigger: p.name, requestedBy: `schedule:${p.name}` });
        d.logger.info("scheduled scan finished", { schedule: p.name, scanId: scan.scanId, status: scan.status, next: p.due?.toISOString() });
      } else {
        const scan = await processNextRequest(d);
        if (scan) d.logger.info("request processed", { scanId: scan.scanId, status: scan.status });
        busy = !!scan;
      }
    } catch (err) {
      d.logger.error("worker error; will try again", { err }); // e.g. storage briefly unavailable
    }
    if (!busy) await sleep(d.pollSeconds * 1000, undefined, { signal: d.signal }).catch(() => undefined);
  }
}
