import { z } from "zod";
import { SodaError, ageBucketIds, ageBuckets, type AgeBucketId } from "@soda/core";
import { op, type OpContext } from "../operation.ts";
import { keyset, pageInput, pickSort, sortDir, toPage, type SortSpec } from "../paging.ts";
import { bool, driveKey, int, itemKey, siteKey } from "./inputs.ts";
import { whoHasAccess } from "./access.ts";

const ITEM_COLS = `i.item_key, i.drive_key, i.site_key, i.parent_key, i.name, i.ext, i.is_folder, i.path, i.size,
  i.total_files, i.modified_at, i.created_at, i.has_unique_perms, i.share_scope,
  mb.display_name AS modified_by_name`;

// Folders stay above files in both directions, like Explorer.
const foldersFirstNum = (e: string) => (d: "asc" | "desc") => `(CASE WHEN i.is_folder THEN ${d === "desc" ? "1e18" : "0"} ELSE ${d === "desc" ? "0" : "1e18"} END) + ${e}`;
const foldersFirstText = (e: string) => (d: "asc" | "desc") => `(CASE WHEN i.is_folder THEN '${d === "asc" ? "0" : "1"}' ELSE '${d === "asc" ? "1" : "0"}' END) || ${e}`;
const childSorts = {
  size: { expr: foldersFirstNum("i.size"), dir: "desc" },
  name: { expr: foldersFirstText("i.name_lc"), dir: "asc" },
  modified: { expr: foldersFirstNum("coalesce(epoch_ms(i.modified_at), 0)"), dir: "desc" },
  files: { expr: foldersFirstNum("coalesce(i.total_files, 0)"), dir: "desc" },
  modifiedBy: { expr: foldersFirstText("lower(coalesce(mb.display_name, ''))"), dir: "asc" },
  perms: { expr: foldersFirstNum("CASE WHEN i.has_unique_perms THEN 1 ELSE 0 END"), dir: "desc" },
  sharing: { expr: foldersFirstNum("coalesce(i.share_scope, 0)"), dir: "desc" },
} satisfies Record<string, SortSpec>;

const largestSorts = {
  size: { expr: "i.size", dir: "desc" },
  name: { expr: "i.name_lc", dir: "asc" },
  site: { expr: "lower(st.title)", dir: "asc" },
  modified: { expr: "coalesce(epoch_ms(i.modified_at), 0)", dir: "desc" },
  modifiedBy: { expr: "lower(coalesce(mb.display_name, ''))", dir: "asc" },
  path: { expr: "lower(i.path)", dir: "asc" },
} satisfies Record<string, SortSpec>;

export const itemsChildren = op({
  name: "items.children",
  summary: "Explorer: the contents of a folder (or library root), folders first, with rolled-up sizes",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["item_key", "name", "is_folder", "size", "total_files", "modified_at", "modified_by_name", "has_unique_perms", "share_scope"],
  input: z.object({
    driveKey: driveKey().optional(),
    parentKey: itemKey().optional().describe("Folder item key; omit with driveKey for the library root"),
    sort: z.enum(Object.keys(childSorts) as [keyof typeof childSorts]).optional(),
    dir: sortDir(),
    foldersOnly: bool().optional().describe("Only subfolders (for folder trees)"),
    ...pageInput,
  }),
  async run(ctx, i) {
    let parent = i.parentKey;
    if (!parent) {
      if (!i.driveKey) throw new SodaError("VALIDATION", "Give driveKey (library root) or parentKey (folder)");
      const [d] = await ctx.sql<{ root_key: number }>(`SELECT root_key FROM drive WHERE drive_key = $d`, { d: i.driveKey });
      if (!d) throw SodaError.notFound("Library");
      parent = d.root_key;
    }
    const s = pickSort(childSorts, i.sort, "size", i.dir);
    const k = keyset(s, "i.item_key", i.cursor, i.limit);
    const rows = await ctx.sql(
      `SELECT ${ITEM_COLS}, ${k.select} FROM item i LEFT JOIN principal mb ON mb.principal_key = i.modified_by
       WHERE i.parent_key = $parent${i.foldersOnly ? " AND i.is_folder" : ""}${k.where} ORDER BY ${k.order} LIMIT $_limit`,
      { parent, ...k.params },
    );
    const [folder] = await ctx.sql(`SELECT item_key, name, path, size, total_files, drive_key, site_key FROM item WHERE item_key = $parent`, { parent });
    return { folder, ...toPage(rows, i.limit) };
  },
});

export const itemsGet = op({
  name: "items.get",
  summary: "One file or folder: details, location, who has access and sharing links",
  role: "reader",
  kind: "read",
  snapshot: true,
  input: z.object({ itemKey: itemKey() }),
  async run(ctx, i) {
    const [item] = await ctx.sql(
      `SELECT ${ITEM_COLS}, i.graph_id, i.quick_xor_hash, i.first_seen_scan, cb.display_name AS created_by_name,
              s.title AS site_title, s.url AS site_url, d.name AS library, d.web_url AS library_url
       FROM item i JOIN site s USING (site_key) JOIN drive d ON d.drive_key = i.drive_key
       LEFT JOIN principal mb ON mb.principal_key = i.modified_by LEFT JOIN principal cb ON cb.principal_key = i.created_by
       WHERE i.item_key = $k`,
      { k: i.itemKey },
    );
    if (!item) throw SodaError.notFound("Item");
    const access = await whoHasAccess(ctx, { itemKey: i.itemKey });
    const links = await ctx.sql(
      `SELECT l.scope, l.link_type, l.created_at, l.expires_at, l.has_password, l.recipient_count, p.display_name AS created_by
       FROM sharing_link l JOIN securable s USING (securable_key) LEFT JOIN principal p ON p.principal_key = l.created_by
       WHERE s.item_key = $k ORDER BY l.scope`,
      { k: i.itemKey },
    );
    return { item, access, links };
  },
});

export const itemsSearch = op({
  name: "items.search",
  summary: "Find files and folders by name (starts-with by default, or contains)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["item_key", "name", "path", "size", "modified_at", "site_title"],
  input: z.object({
    q: z.string().min(2).max(200).describe("Name text"),
    contains: bool().optional().describe("Match anywhere in the name (slower) instead of starts-with"),
    siteKey: siteKey().optional(),
    foldersOnly: bool().optional(),
    ...pageInput,
  }),
  async run(ctx, i) {
    const s = { expr: "i.name_lc", dir: "asc" as const };
    const k = keyset(s, "i.item_key", i.cursor, i.limit);
    const where = [i.contains ? "i.name_lc LIKE $pat" : "starts_with(i.name_lc, $q)"];
    if (i.siteKey) where.push("i.site_key = $site");
    if (i.foldersOnly) where.push("i.is_folder");
    const rows = await ctx.sql(
      `SELECT ${ITEM_COLS}, st.title AS site_title, ${k.select}
       FROM item i JOIN site st USING (site_key) LEFT JOIN principal mb ON mb.principal_key = i.modified_by
       WHERE i.parent_key IS NOT NULL AND ${where.join(" AND ")}${k.where} ORDER BY ${k.order} LIMIT $_limit`,
      { q: i.q.toLowerCase(), pat: `%${i.q.toLowerCase()}%`, site: i.siteKey, ...k.params },
    );
    return toPage(rows, i.limit);
  },
});

/** Adds the `age` filter value to agg_age rows. */
export const withAgeIds = (rows: Record<string, unknown>[]) => rows.map((r) => ({ id: ageBuckets.find((b) => b.label === r.bucket)?.id, ...r }));

/**
 * SQL for a "last modified" bucket. Boundaries are counted back from the scan, as in the snapshot's own totals, so a
 * bucket's list always matches its bar.
 */
function ageFilter(id: AgeBucketId): string {
  const n = ageBuckets.findIndex((b) => b.id === id);
  const newerThan = (days: number) => `i.modified_at >= $asOf::TIMESTAMP - INTERVAL ${days} DAY`;
  const days = ageBuckets[n]!.days;
  const newer = n > 0 ? ageBuckets[n - 1]!.days : null;
  // Files with no date land in the oldest bucket.
  return [...(days === null ? [] : [newerThan(days)]), ...(newer === null ? [] : [`NOT coalesce(${newerThan(newer)}, false)`])].join(" AND ");
}

/** The time the snapshot's age and stale figures are relative to, and its stale threshold. */
async function snapshotClock(ctx: OpContext): Promise<{ asOf: string; staleDays: number }> {
  const m = await ctx.snapshots.ensure();
  const staleDays = m.staleDays ?? (await ctx.meta.getSettings()).staleDays;
  if (m.asOf) return { asOf: m.asOf, staleDays };
  const [r] = await ctx.sql<{ at: string | null }>(`SELECT max(scanned_at) AS at FROM site_stats WHERE scan_id = $scan`, { scan: m.scanId });
  return { asOf: r?.at ?? m.createdAt, staleDays };
}

export const filesLargest = op({
  name: "files.largest",
  summary: "Files by size (largest first) or date, filtered by site, type, age, staleness or name",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["item_key", "name", "size", "modified_at", "site_title", "path"],
  input: z.object({
    siteKey: siteKey().optional(),
    ext: z.string().max(100).optional().describe("File type, e.g. mp4; (none) = no extension"),
    age: z.enum(ageBucketIds).optional().describe("Last modified before the scan: 30d (<30 days), 6m, 1y, 2y (1–2 years), 3y (2–3 years), older"),
    stale: bool().optional().describe("Only files older than the stale threshold at the time of the scan"),
    search: z.string().max(200).optional().describe("Text in the file name"),
    minMb: int().min(0).optional(),
    sort: z.enum(Object.keys(largestSorts) as [keyof typeof largestSorts]).optional().describe("Default size: the largest files are found first, then re-ordered"),
    dir: sortDir(),
    ...pageInput,
  }),
  async run(ctx, i) {
    const k = keyset(pickSort(largestSorts, i.sort, "size", i.dir), "i.item_key", i.cursor, i.limit);
    const where = ["NOT i.is_folder"];
    if (i.siteKey) where.push("i.site_key = $site");
    const ext = i.ext?.toLowerCase().replace(/^\./, "");
    if (ext === "(none)") where.push("coalesce(i.ext, '') = ''");
    else if (ext) where.push("i.ext = $ext");
    if (i.minMb !== undefined) where.push("i.size >= $min");
    if (i.search) where.push("contains(i.name_lc, $text)");
    if (i.age) where.push(ageFilter(i.age));
    if (i.stale) where.push("i.modified_at < $asOf::TIMESTAMP - to_days($staleDays)");
    const clock = i.age || i.stale ? await snapshotClock(ctx) : undefined;
    const filter = where.join(" AND ");
    const params = { site: i.siteKey, ext, min: (i.minMb ?? 0) * 1024 * 1024, text: i.search?.toLowerCase(), ...clock };
    const rows = await ctx.sql(
      `SELECT ${ITEM_COLS}, st.title AS site_title, ${k.select} FROM item i JOIN site st USING (site_key)
       LEFT JOIN principal mb ON mb.principal_key = i.modified_by
       WHERE ${filter}${k.where} ORDER BY ${k.order} LIMIT $_limit`,
      { ...params, ...k.params },
    );
    if (i.cursor) return toPage(rows, i.limit); // totals come with the first page
    const [t] = await ctx.sql<{ total: number; total_bytes: number }>(`SELECT count(*) AS total, coalesce(sum(i.size), 0) AS total_bytes FROM item i WHERE ${filter}`, params);
    return { ...toPage(rows, i.limit, t!.total), totalBytes: t!.total_bytes };
  },
});

export const filesStale = op({
  name: "files.stale",
  summary: "Stale content: files not modified for N days, by site (or the files themselves for one site)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["site_key", "title", "stale_files", "stale_bytes", "pct_stale"],
  input: z.object({ days: int().min(30).max(7300).optional().describe("Default: the stale threshold in settings"), siteKey: siteKey().optional(), ...pageInput }),
  async run(ctx, i) {
    const days = i.days ?? (await ctx.meta.getSettings()).staleDays;
    if (i.siteKey) {
      const k = keyset({ expr: "i.size", dir: "desc" }, "i.item_key", i.cursor, i.limit);
      const rows = await ctx.sql(
        `SELECT ${ITEM_COLS}, ${k.select} FROM item i LEFT JOIN principal mb ON mb.principal_key = i.modified_by
         WHERE i.site_key = $site AND NOT i.is_folder AND i.modified_at < now() - to_days($days)${k.where} ORDER BY ${k.order} LIMIT $_limit`,
        { site: i.siteKey, days, ...k.params },
      );
      return { days, ...toPage(rows, i.limit) };
    }
    const items = await ctx.sql(
      `SELECT s.site_key, s.title, s.kind, count(*) AS stale_files, sum(i.size) AS stale_bytes,
              round(100.0 * sum(i.size) / nullif(max(s.file_bytes), 0), 1) AS pct_stale
       FROM item i JOIN site s USING (site_key)
       WHERE NOT i.is_folder AND i.modified_at < now() - to_days($days)
       GROUP BY 1, 2, 3 ORDER BY stale_bytes DESC LIMIT $limit`,
      { days, limit: i.limit },
    );
    return { days, items, nextCursor: null };
  },
});

export const filesDuplicates = op({
  name: "files.duplicates",
  summary: "Files stored more than once (same content hash and size), ranked by wasted space",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["name", "size", "copies", "wasted_bytes", "sites"],
  input: z.object({ siteKey: siteKey().optional(), minMb: int().min(0).default(1), limit: int().min(1).max(500).default(50) }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `SELECT any_value(name) AS name, size, count(*) AS copies, (count(*) - 1) * size AS wasted_bytes,
              count(DISTINCT site_key) AS sites, list(item_key ORDER BY item_key)[1:10] AS item_keys
       FROM item WHERE NOT is_folder AND quick_xor_hash IS NOT NULL AND size >= $min ${i.siteKey ? "AND site_key = $site" : ""}
       GROUP BY quick_xor_hash, size HAVING count(*) > 1 ORDER BY wasted_bytes DESC LIMIT $limit`,
      { min: i.minMb * 1024 * 1024, site: i.siteKey, limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});

export const reportsFileTypes = op({
  name: "reports.filetypes",
  summary: "Storage by file type (whole tenant or one site)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["ext", "files", "bytes", "pct_bytes"],
  input: z.object({ siteKey: siteKey().optional(), limit: int().min(1).max(500).default(30) }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `SELECT coalesce(nullif(ext, ''), '(none)') AS ext, sum(files) AS files, sum(bytes) AS bytes, round(100.0 * sum(bytes) / sum(sum(bytes)) OVER (), 1) AS pct_bytes
       FROM agg_filetype ${i.siteKey ? "WHERE site_key = $site" : ""} GROUP BY 1 ORDER BY bytes DESC LIMIT $limit`,
      { site: i.siteKey, limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});
