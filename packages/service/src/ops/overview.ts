import { z } from "zod";
import { op } from "../operation.ts";
import { withAgeIds } from "./items.ts";

export const statusGet = op({
  name: "status.get",
  summary: "Current snapshot, coverage and the latest scans",
  role: "reader",
  kind: "read",
  snapshot: false,
  input: z.object({}),
  async run(ctx) {
    let snapshot = null;
    try {
      snapshot = await ctx.snapshots.ensure();
    } catch {
      /* no snapshot yet */
    }
    const scans = await ctx.meta.listScans(5);
    return {
      snapshot: snapshot && { scanId: snapshot.scanId, createdAt: snapshot.createdAt, depth: snapshot.depth, coverage: snapshot.coverage, tables: Object.fromEntries(snapshot.files.map((f) => [f.table, f.rows])) },
      lastScans: scans.map((s) => ({ scanId: s.scanId, status: s.status, trigger: s.trigger, depth: s.depth, mode: s.mode, startedAt: s.startedAt, finishedAt: s.finishedAt, items: s.stats?.items, error: s.error })),
    };
  },
});

export const overviewGet = op({
  name: "overview.get",
  summary: "Tenant KPIs: storage, sites, files, exposure, stale content, top sites, file types and file age",
  role: "reader",
  kind: "read",
  snapshot: true,
  input: z.object({}),
  async run(ctx) {
    const [k] = await ctx.sql(`
      SELECT count(*) FILTER (WHERE kind <> 'subsite') AS sites, count(*) FILTER (WHERE kind = 'onedrive') AS onedrives, count(*) FILTER (WHERE kind = 'subsite') AS subsites,
             sum(storage_used) FILTER (WHERE kind <> 'subsite') AS storage_used, sum(file_count) AS files, sum(folder_count) AS folders,
             sum(file_bytes) AS file_bytes, sum(stale_bytes) AS stale_bytes, sum(stale_files) AS stale_files,
             sum(anyone_links) AS anyone_links, sum(org_links) AS org_links,
             count(*) FILTER (WHERE owner_count = 0 AND kind NOT IN ('onedrive', 'subsite')) AS ownerless_sites
      FROM site`);
    const [ext] = await ctx.sql(`SELECT count(*) AS external_users FROM principal WHERE kind = 'guest' OR (is_external AND kind IN ('user','unknown'))`);
    const [unique] = await ctx.sql(`SELECT count(*) FILTER (WHERE kind <> 'site') AS unique_perm_objects FROM securable`);
    const topSites = await ctx.sql(`SELECT site_key, title, kind, storage_used, file_count FROM site WHERE kind <> 'subsite' ORDER BY storage_used DESC NULLS LAST LIMIT 10`);
    const fileTypes = await ctx.sql(`SELECT coalesce(nullif(ext, ''), '(none)') AS ext, sum(files) AS files, sum(bytes) AS bytes FROM agg_filetype GROUP BY 1 ORDER BY bytes DESC LIMIT 8`);
    const age = await ctx.sql(`SELECT bucket, sum(files) AS files, sum(bytes) AS bytes FROM agg_age GROUP BY 1 ORDER BY min(bucket_order)`);
    const exposure = await ctx.sql(`
      SELECT site_key, title, anyone_links, org_links, external_principals FROM site
      WHERE anyone_links + org_links + external_principals > 0
      ORDER BY anyone_links DESC, external_principals DESC LIMIT 5`);
    const fileBytes = Number(k?.file_bytes ?? 0);
    return {
      ...k,
      ...ext,
      ...unique,
      stale_pct: fileBytes ? Math.round((Number(k?.stale_bytes ?? 0) / fileBytes) * 1000) / 10 : 0,
      topSites,
      fileTypes,
      age: withAgeIds(age),
      exposure,
    };
  },
});

export const reportsTrend = op({
  name: "reports.trend",
  summary: "Tenant totals at each scan: storage, files, sites and Anyone links over time",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["scan_id", "scanned_at", "storage_used", "file_bytes", "files", "sites", "anyone_links"],
  input: z.object({ limit: z.coerce.number().int().min(1).max(400).default(60).describe("Most recent scans to include") }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `SELECT * FROM (
         SELECT scan_id, max(scanned_at) AS scanned_at, sum(storage_used) AS storage_used, sum(file_bytes) AS file_bytes, sum(file_count) AS files, count(storage_used) AS sites, sum(anyone_links) AS anyone_links
         FROM site_stats GROUP BY 1 ORDER BY 2 DESC, 1 DESC LIMIT $n) ORDER BY scanned_at, scan_id`,
      { n: i.limit },
    );
    return { items, nextCursor: null };
  },
});
