import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SodaError, newScanId, scanDepths, scanModes, scanScopeSchema, settingsSchema, type Scan, type ScanRequestMessage } from "@soda/core";
import { op } from "../operation.ts";
import { int } from "./inputs.ts";

export const scansList = op({
  name: "scans.list",
  summary: "Recent scans with status, duration and counts",
  role: "reader",
  kind: "read",
  snapshot: false,
  columns: ["scanId", "status", "trigger", "depth", "mode", "createdAt", "startedAt", "finishedAt", "items", "errors"],
  input: z.object({ limit: int().min(1).max(200).default(20), before: z.string().optional() }),
  async run(ctx, i) {
    const scans = await ctx.meta.listScans(i.limit, i.before);
    const items = scans.map((s) => ({
      scanId: s.scanId,
      status: s.status,
      trigger: s.trigger,
      requestedBy: s.requestedBy,
      depth: s.depth.join(","),
      mode: s.mode,
      createdAt: s.createdAt,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      items: s.stats?.items ?? s.progress?.items,
      errors: s.stats?.errors ?? s.progress?.errors,
      changes: s.stats?.changes,
      phase: s.status === "running" ? s.progress?.phase : undefined,
      error: s.error,
    }));
    return { items, nextCursor: scans.length === i.limit ? scans[scans.length - 1]!.scanId : null };
  },
});

export const scansGet = op({
  name: "scans.get",
  summary: "One scan with live progress (poll while it runs)",
  role: "reader",
  kind: "read",
  snapshot: false,
  input: z.object({ scanId: z.string().min(1) }),
  async run(ctx, i) {
    const s = await ctx.meta.getScan(i.scanId);
    if (!s) throw SodaError.notFound("Scan");
    // A scan someone is watching just published: switch to it now rather than at the next poll.
    if (s.snapshotPublished && ctx.snapshots.current()?.scanId !== s.scanId) ctx.snapshots.checkSoon();
    return s;
  },
});

export const scansRequest = op({
  name: "scans.request",
  summary: "Request a scan. It's queued and picked up by the scanner (in Azure within about a minute)",
  role: "admin",
  kind: "write",
  snapshot: false,
  input: z.object({
    depth: z
      .union([z.array(z.enum(scanDepths)), z.string().transform((s) => s.split(",").map((x) => x.trim()))])
      .pipe(z.array(z.enum(scanDepths)).min(1))
      .default(["structure", "content"])
      .describe("Comma list: structure,content,permissions,versions"),
    mode: z.enum(scanModes).default("incremental"),
    scope: z
      .union([scanScopeSchema, z.enum(["all", "sharepoint", "onedrive"]).transform((k) => ({ kind: k }))])
      .default({ kind: "all" })
      .describe("all | sharepoint | onedrive, or {kind:'sites', siteIds:[…]}"),
  }),
  async run(ctx, i) {
    const depth = [...new Set(["structure", ...i.depth])] as Scan["depth"];
    const scanId = newScanId();
    const scan: Scan = { scanId, status: "queued", trigger: "request", requestedBy: ctx.caller.id, depth, mode: i.mode, scope: i.scope as Scan["scope"], createdAt: new Date().toISOString() };
    await ctx.meta.putScan(scan);
    const msg: ScanRequestMessage = { v: 1, scanId, depth, mode: i.mode, scope: scan.scope, requestedBy: ctx.caller.id };
    await ctx.launcher.send(msg);
    return { scanId, status: "queued" };
  },
});

export const scansDelete = op({
  name: "scans.delete",
  summary: "Delete a queued scan request before the scanner picks it up",
  role: "admin",
  kind: "write",
  snapshot: false,
  input: z.object({ scanId: z.string().regex(/^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{6}$/) }),
  async run(ctx, i) {
    const s = await ctx.meta.getScan(i.scanId);
    if (!s) throw SodaError.notFound("Scan");
    if (s.status !== "queued") throw new SodaError("CONFLICT", `Only queued scans can be deleted; this one is ${s.status}.`);
    await ctx.meta.deleteScan(i.scanId);
    // The queue message may still arrive; the scanner rejects requests with no matching queued scan.
    return { deleted: i.scanId };
  },
});

export const settingsGet = op({
  name: "settings.get",
  summary: "Report thresholds and retention settings",
  role: "reader",
  kind: "read",
  snapshot: false,
  input: z.object({}),
  async run(ctx) {
    return ctx.meta.getSettings();
  },
});

export const settingsUpdate = op({
  name: "settings.update",
  summary: "Change thresholds or retention (only the fields you pass)",
  role: "admin",
  kind: "write",
  snapshot: false,
  input: settingsSchema.partial().extend({
    staleDays: int().min(30).max(3650).optional(),
    largeFileMb: int().min(1).optional(),
    inactiveSiteDays: int().min(7).max(3650).optional(),
    departedNoSignInDays: int().min(7).max(3650).optional(),
    snapshotsToKeep: int().min(1).max(60).optional(),
  }),
  async run(ctx, i) {
    const cur = await ctx.meta.getSettings();
    const next = settingsSchema.parse({ ...cur, ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) });
    await ctx.meta.putSettings(next);
    return next;
  },
});

export const auditList = op({
  name: "audit.list",
  summary: "Recent audit events (scans requested, settings changed, exports)",
  role: "admin",
  kind: "read",
  snapshot: false,
  columns: ["at", "actor", "via", "action", "target"],
  input: z.object({ limit: int().min(1).max(1000).default(50) }),
  async run(ctx, i) {
    return { items: await ctx.meta.listAudit(i.limit), nextCursor: null };
  },
});

export const viewsList = op({
  name: "views.list",
  summary: "Your saved views",
  role: "reader",
  kind: "read",
  snapshot: false,
  columns: ["viewId", "name", "operation"],
  input: z.object({}),
  async run(ctx) {
    return { items: await ctx.meta.listViews(ctx.caller.id), nextCursor: null };
  },
});

export const viewsSave = op({
  name: "views.save",
  summary: "Save a named view (an operation + its parameters)",
  role: "reader",
  kind: "write",
  snapshot: false,
  input: z.object({ name: z.string().min(1).max(100), operation: z.string().min(3).max(100), params: z.record(z.string(), z.unknown()).default({}), viewId: z.string().optional() }),
  async run(ctx, i) {
    const view = { userId: ctx.caller.id, viewId: i.viewId ?? randomUUID(), name: i.name, operation: i.operation, params: i.params, createdAt: new Date().toISOString() };
    await ctx.meta.putView(view);
    return view;
  },
});

export const viewsDelete = op({
  name: "views.delete",
  summary: "Delete one of your saved views",
  role: "reader",
  kind: "write",
  snapshot: false,
  input: z.object({ viewId: z.string().min(1) }),
  async run(ctx, i) {
    await ctx.meta.deleteView(ctx.caller.id, i.viewId);
    return { deleted: i.viewId };
  },
});
