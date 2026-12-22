import { z } from "zod";
import { SodaError, changeActions, changeCategories } from "@soda/core";
import { op, type OpContext } from "../operation.ts";
import { keyset, pageInput, pickSort, sortDir, toPage, type SortSpec } from "../paging.ts";
import { bool, siteKey } from "./inputs.ts";

const scanIdInput = () => z.string().regex(/^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{6}$/).describe("Scan ID (from scans list)");

async function openLog(ctx: OpContext, scanId: string) {
  const s = await ctx.meta.getScan(scanId);
  if (!s) throw SodaError.notFound("Scan");
  if (s.status !== "completed") return { reason: s.status === "running" || s.status === "queued" ? "Changes appear here when the scan finishes." : `This scan ${s.status === "failed" ? "failed" : `was ${s.status}`}, so it changed nothing.` };
  const r = await ctx.changeLogs.get(scanId);
  return "reason" in r ? r : { info: r.info, from: ctx.queries.fileSource(r.file) };
}

const n = (where: string) => `count(*) FILTER (WHERE ${where})`;

export const scansDiff = op({
  name: "scans.diff",
  summary: "What changed in a scan compared with the one before it: counts by kind, and the sites that changed most",
  role: "reader",
  kind: "read",
  snapshot: true,
  input: z.object({ scanId: scanIdInput() }),
  async run(ctx, i) {
    const log = await openLog(ctx, i.scanId);
    if (!("from" in log)) return { available: false as const, reason: log.reason };
    const [counts, sites, types] = await Promise.all([
      ctx.sql(`SELECT category, action, count(*) AS n, ${n("NOT nested")} AS top, sum(delta_bytes) AS bytes FROM ${log.from} GROUP BY 1, 2 ORDER BY 1, 2`),
      ctx.sql(`SELECT site_key, any_value(site_title) AS title, ${n("NOT nested")} AS changes, ${n("category = 'file' AND action = 'added'")} AS added, ${n("category = 'file' AND action = 'modified'")} AS modified,
                 ${n("category = 'file' AND action = 'deleted'")} AS deleted, coalesce(sum(delta_bytes) FILTER (WHERE category = 'file'), 0) AS bytes
               FROM ${log.from} WHERE site_key IS NOT NULL GROUP BY 1 ORDER BY abs(bytes) DESC, changes DESC LIMIT 12`),
      ctx.sql(`SELECT coalesce(nullif(ext, ''), '(none)') AS ext, count(*) AS n, sum(delta_bytes) AS bytes FROM ${log.from} WHERE category = 'file' GROUP BY 1 ORDER BY abs(sum(delta_bytes)) DESC, n DESC LIMIT 10`),
    ]);
    return { available: true as const, ...log.info, counts, sites, types };
  },
});

const changeSorts = {
  log: { expr: "change_key", dir: "asc" },
  name: { expr: "lower(coalesce(name, ''))", dir: "asc" },
  site: { expr: "lower(coalesce(site_title, ''))", dir: "asc" },
  action: { expr: "action || ' ' || category", dir: "asc" },
  size: { expr: "delta_bytes", dir: "desc" },
  at: { expr: "coalesce(epoch_ms(changed_at), 0)", dir: "desc" },
  by: { expr: "lower(coalesce(by_name, principal, ''))", dir: "asc" },
  path: { expr: "lower(coalesce(path, ''))", dir: "asc" },
} satisfies Record<string, SortSpec>;

const list = <T extends readonly [string, ...string[]]>(values: T, what: string) =>
  z
    .union([z.array(z.string()), z.string().transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.enum(values)).min(1))
    .optional()
    .describe(`${what} (comma list): ${values.join(", ")}`);

export const scansChanges = op({
  name: "scans.changes",
  summary: "Change log of a scan: each site, library, folder, file, permission, link and group member that changed since the scan before it",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["category", "action", "name", "site_title", "library", "path", "what", "principal", "before_value", "after_value", "size_before", "size_after", "delta_bytes", "changed_at", "by_name"],
  input: z.object({
    scanId: scanIdInput(),
    category: list(changeCategories, "Only these kinds"),
    action: list(changeActions, "Only these changes"),
    siteKey: siteKey().optional(),
    search: z.string().max(200).optional().describe("Text in the name, path or person"),
    nested: bool().optional().describe("Also list what's inside added or deleted folders, libraries and sites (otherwise only the outermost one)"),
    sort: z.enum(Object.keys(changeSorts) as [keyof typeof changeSorts]).optional().describe("Default log: grouped by site, then location"),
    dir: sortDir(),
    ...pageInput,
  }),
  async run(ctx, i) {
    const log = await openLog(ctx, i.scanId);
    if (!("from" in log)) return { items: [], nextCursor: null, total: 0, note: log.reason };
    const where = ["true"];
    // The enum above is the allow-list, so these are safe to inline.
    if (i.category) where.push(`category IN (${i.category.map((c) => `'${c}'`).join(", ")})`);
    if (i.action) where.push(`action IN (${i.action.map((a) => `'${a}'`).join(", ")})`);
    if (i.siteKey) where.push("site_key = $inSite");
    if (i.search) where.push("(contains(lower(coalesce(name, '')), $text) OR contains(lower(coalesce(path, '')), $text) OR contains(lower(coalesce(principal, '')), $text) OR contains(lower(coalesce(by_name, '')), $text))");
    if (!i.nested) where.push("NOT nested");
    const filter = where.join(" AND ");
    const k = keyset(pickSort(changeSorts, i.sort, "log", i.dir), "change_key", i.cursor, i.limit);
    const params = { inSite: i.siteKey, text: i.search?.toLowerCase(), ...k.params };
    const rows = await ctx.sql(`SELECT *, ${k.select} FROM ${log.from} WHERE ${filter}${k.where} ORDER BY ${k.order} LIMIT $_limit`, params);
    const [t] = await ctx.sql<{ total: number }>(`SELECT count(*) AS total FROM ${log.from} WHERE ${filter}`, params);
    return toPage(rows, i.limit, t!.total);
  },
});
