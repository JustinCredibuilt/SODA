import { z } from "zod";
import { SodaError, siteCollectionSql } from "@soda/core";
import { withAgeIds } from "./items.ts";
import { op } from "../operation.ts";
import { keyset, pageInput, pickSort, sortDir, toPage, type SortSpec } from "../paging.ts";
import { bool, int, siteKey } from "./inputs.ts";

/** File bytes in each top-level site's subsites. */
const SUBSITE_BYTES = `(SELECT ${siteCollectionSql("graph_id")} AS coll, sum(file_bytes) AS sub_bytes FROM site WHERE kind = 'subsite' GROUP BY 1)`;
/** Storage SharePoint reports that isn't in any file SODA can list: older versions, recycle bins, hidden content. */
const HIDDEN_BYTES = "(CASE WHEN kind = 'subsite' THEN 0 ELSE greatest(0, coalesce(storage_used, 0) - coalesce(file_bytes, 0) - coalesce(sub_bytes, 0)) END)::BIGINT";

const siteSorts = {
  hidden: { expr: HIDDEN_BYTES, dir: "desc" },
  storage: { expr: "coalesce(storage_used, 0)", dir: "desc" },
  files: { expr: "coalesce(file_count, 0)", dir: "desc" },
  stale: { expr: "coalesce(stale_bytes, 0)", dir: "desc" },
  title: { expr: "lower(coalesce(title, url))", dir: "asc" },
  activity: { expr: "coalesce(epoch_ms(last_activity), 0)", dir: "asc" },
  anyone: { expr: "coalesce(anyone_links, 0)", dir: "desc" },
  external: { expr: "coalesce(external_principals, 0)", dir: "desc" },
  unique: { expr: "coalesce(unique_perm_objects, 0)", dir: "desc" },
  kind: { expr: "kind", dir: "asc" },
  quota: { expr: "coalesce(storage_used::DOUBLE / nullif(storage_quota, 0), 0)", dir: "desc" },
  owners: { expr: "coalesce(owner_count, 0)", dir: "asc" },
  status: { expr: "scan_status", dir: "asc" },
  url: { expr: "lower(url)", dir: "asc" },
} satisfies Record<string, SortSpec>;

export const sitesList = op({
  name: "sites.list",
  summary: "Sites with storage, files, activity, owners and exposure. Filter and sort for most site-level reports",
  description: "Covers sites by storage, ownerless, inactive and empty sites, and OneDrive usage.",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["site_key", "title", "kind", "storage_used", "file_count", "last_activity", "owner_count", "anyone_links", "external_principals"],
  input: z.object({
    kind: z.enum(["team", "communication", "classic", "onedrive", "channel", "other", "subsite", "sharepoint"]).optional().describe("Site kind; 'sharepoint' = everything except OneDrive"),
    search: z.string().max(200).optional().describe("Text in title or URL"),
    ownerless: bool().optional().describe("Only sites with no owner"),
    inactiveDays: int().min(1).optional().describe("Only sites with no activity for this many days"),
    empty: bool().optional().describe("Only sites with no files"),
    anyoneLinks: bool().optional().describe("Only sites with Anyone links"),
    scanStatus: z.enum(["ok", "access_denied", "locked", "error"]).optional().describe("Only sites the last scan could read (ok), couldn't open (access_denied), found locked (locked, e.g. departed users' OneDrives) or failed on (error)"),
    sort: z.enum(Object.keys(siteSorts) as [keyof typeof siteSorts]).optional(),
    dir: sortDir(),
    ...pageInput,
  }),
  async run(ctx, i) {
    const s = pickSort(siteSorts, i.sort, "storage", i.dir);
    const k = keyset(s, "site_key", i.cursor, i.limit);
    const where: string[] = ["true"];
    if (i.kind === "sharepoint") where.push("kind <> 'onedrive'");
    else if (i.kind) where.push("kind = $kind");
    if (i.search) where.push("(lower(title) LIKE $q OR lower(url) LIKE $q)");
    if (i.ownerless) where.push("owner_count = 0 AND kind <> 'subsite'"); // subsites normally inherit their owners
    if (i.inactiveDays) where.push("(last_activity IS NULL OR last_activity < now() - to_days($inactive))");
    if (i.empty) where.push("coalesce(file_count, 0) = 0 AND scan_status = 'ok'"); // unreadable sites aren't "empty"
    if (i.scanStatus) where.push("scan_status = $scanStatus");
    if (i.anyoneLinks) where.push("anyone_links > 0");
    const params = { kind: i.kind, scanStatus: i.scanStatus, q: i.search ? `%${i.search.toLowerCase()}%` : undefined, inactive: i.inactiveDays, ...k.params };
    const filter = where.join(" AND ");
    const rows = await ctx.sql(
      `SELECT site_key, title, url, kind, storage_used, storage_quota, file_count, folder_count, file_bytes, stale_bytes,
              last_activity, owner_count, anyone_links, org_links, external_principals, unique_perm_objects, sensitivity, is_teams, scan_status, ${HIDDEN_BYTES} AS hidden_bytes, ${k.select}
       FROM site LEFT JOIN ${SUBSITE_BYTES} sb ON sb.coll = ${siteCollectionSql("graph_id")} WHERE ${filter}${k.where} ORDER BY ${k.order} LIMIT $_limit`,
      params,
    );
    const [{ total }] = (await ctx.sql(`SELECT count(*) AS total FROM site WHERE ${filter}`, params)) as [{ total: number }];
    return toPage(rows, i.limit, total);
  },
});

export const sitesGet = op({
  name: "sites.get",
  summary: "One site: storage, libraries, file types, age profile and storage trend",
  role: "reader",
  kind: "read",
  snapshot: true,
  input: z.object({ siteKey: siteKey() }),
  async run(ctx, i) {
    const [site] = await ctx.sql(`SELECT * FROM site WHERE site_key = $siteKey`, { siteKey: i.siteKey });
    if (!site) throw SodaError.notFound("Site");
    const [libraries, fileTypes, age, trend, owner, owners, family] = await Promise.all([
      ctx.sql(`SELECT drive_key, name, drive_type, web_url, root_key, file_count, folder_count, file_bytes FROM drive WHERE site_key = $siteKey ORDER BY file_bytes DESC`, { siteKey: i.siteKey }),
      ctx.sql(`SELECT coalesce(nullif(ext, ''), '(none)') AS ext, sum(files) AS files, sum(bytes) AS bytes FROM agg_filetype WHERE site_key = $siteKey GROUP BY 1 ORDER BY bytes DESC LIMIT 10`, { siteKey: i.siteKey }),
      ctx.sql(`SELECT bucket, files, bytes FROM agg_age WHERE site_key = $siteKey ORDER BY bucket_order`, { siteKey: i.siteKey }),
      ctx.sql(`SELECT scan_id, scanned_at, coalesce(storage_used, file_bytes) AS storage_used, file_count, file_bytes FROM site_stats WHERE site_key = $siteKey ORDER BY scanned_at`, { siteKey: i.siteKey }),
      ctx.sql(`SELECT p.principal_key, p.display_name, p.upn FROM principal p JOIN site s ON s.owner_principal = p.principal_key WHERE s.site_key = $siteKey`, { siteKey: i.siteKey }),
      // Everyone counted in owner_count: site owner, Microsoft 365 group owners, and people with Full Control of the site
      ctx.sql(
        `SELECT DISTINCT p.principal_key, p.display_name, p.upn FROM (
           SELECT owner_principal AS pk FROM site WHERE site_key = $siteKey
           UNION ALL SELECT m.member_key FROM site s JOIN principal g ON g.ref = s.group_id JOIN membership m ON m.group_key = g.principal_key AND m.is_owner WHERE s.site_key = $siteKey
           UNION ALL SELECT coalesce(c.member_key, g.principal_key) FROM securable s JOIN perm_grant g USING (securable_key) LEFT JOIN closure c ON c.group_key = g.principal_key
             WHERE s.kind = 'site' AND s.site_key = $siteKey AND g.role_rank >= 100
         ) o JOIN principal p ON p.principal_key = o.pk WHERE p.kind IN ('user', 'guest') ORDER BY p.display_name, p.principal_key LIMIT 50`,
        { siteKey: i.siteKey },
      ),
      ctx.sql<{ site_key: number; kind: string; url: string }>(
        `SELECT o.site_key, o.title, o.url, o.kind, o.file_count, o.folder_count, o.file_bytes FROM site s JOIN site o ON o.site_key <> s.site_key AND ${siteCollectionSql("o.graph_id")} = ${siteCollectionSql("s.graph_id")}
         WHERE s.site_key = $siteKey AND s.graph_id LIKE '%,%,%' ORDER BY o.file_bytes DESC`,
        { siteKey: i.siteKey },
      ),
    ]);
    const base = `${String(site.url).replace(/\/$/, "").toLowerCase()}/`;
    const subsites = family.filter((f) => f.kind === "subsite" && f.url.toLowerCase().startsWith(base));
    const parent = site.kind === "subsite" ? (family.find((f) => f.kind !== "subsite") ?? null) : null;
    return { site, parent, subsites, owner: owner[0] ?? null, owners, libraries, fileTypes, age: withAgeIds(age), trend };
  },
});

export const sitesGrowth = op({
  name: "sites.growth",
  summary: "Storage growth per site between the two most recent scans (or a chosen earlier scan)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["site_key", "title", "storage_now", "storage_before", "delta_bytes", "delta_pct"],
  input: z.object({ since: z.string().optional().describe("Compare with this scan ID (default: previous scan)"), order: z.enum(["growth", "movement"]).default("growth").describe("growth: most growth first; movement: biggest change first, either way"), limit: int().min(1).max(1000).default(50) }),
  async run(ctx, i) {
    const scans = (await ctx.sql<{ scan_id: string }>(`SELECT DISTINCT scan_id FROM site_stats ORDER BY scan_id DESC`)).map((r) => r.scan_id);
    const now = scans[0];
    const before = i.since ?? scans[1];
    if (!now || !before) return { items: [], note: "Need at least two scans to show growth." };
    const items = await ctx.sql(
      `SELECT s.site_key, s.title, n.storage_used AS storage_now, b.storage_used AS storage_before,
              n.storage_used - coalesce(b.storage_used, 0) AS delta_bytes,
              CASE WHEN coalesce(b.storage_used, 0) = 0 THEN NULL ELSE round(100.0 * (n.storage_used - b.storage_used) / b.storage_used, 1) END AS delta_pct
       FROM site_stats n JOIN site s USING (site_key)
       LEFT JOIN site_stats b ON b.site_key = n.site_key AND b.scan_id = $before
       WHERE n.scan_id = $now AND n.storage_used IS NOT NULL ORDER BY ${i.order === "movement" ? "abs(delta_bytes)" : "delta_bytes"} DESC NULLS LAST LIMIT $limit`,
      { now, before, limit: i.limit },
    );
    return { from: before, to: now, items };
  },
});
