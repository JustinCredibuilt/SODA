import { z } from "zod";
import { SodaError } from "@soda/core";
import { op, type OpContext } from "../operation.ts";
import { keyset, pageInput, pickSort, sortDir, toPage, type SortSpec } from "../paging.ts";
import { bool, int, itemKey, principalKey, siteKey } from "./inputs.ts";

/**
 * Who can reach a site or item. For items, the effective permissions are those of the nearest
 * securable at or above it (item with unique permissions → library → site).
 */
export async function whoHasAccess(ctx: OpContext, target: { siteKey?: number; itemKey?: number }) {
  let securable: Record<string, unknown> | undefined;
  if (target.itemKey) {
    [securable] = await ctx.sql(
      `WITH RECURSIVE up(item_key, parent_key, lvl) AS (
         SELECT item_key, parent_key, 0 FROM item WHERE item_key = $k
         UNION ALL SELECT i.item_key, i.parent_key, up.lvl + 1 FROM item i JOIN up ON i.item_key = up.parent_key)
       SELECT * FROM (
         SELECT s.securable_key, s.kind, s.url, up.lvl AS distance FROM securable s JOIN up ON s.item_key = up.item_key
         UNION ALL SELECT s.securable_key, s.kind, s.url, 1000 FROM securable s JOIN item i ON i.item_key = $k WHERE s.kind = 'list' AND s.drive_key = i.drive_key
         UNION ALL SELECT s.securable_key, s.kind, s.url, 2000 FROM securable s JOIN item i ON i.item_key = $k WHERE s.kind = 'site' AND s.site_key = i.site_key
       ) ORDER BY distance LIMIT 1`,
      { k: target.itemKey },
    );
  } else if (target.siteKey) {
    [securable] = await ctx.sql(`SELECT securable_key, kind, url, 0 AS distance FROM securable WHERE kind = 'site' AND site_key = $s`, { s: target.siteKey });
  }
  if (!securable) return { inheritedFrom: null, principals: [], note: "No permission data for this location yet (run a scan with the permissions depth)." };
  const principals = await ctx.sql(
    `WITH g AS (SELECT principal_key, role, role_rank FROM perm_grant WHERE securable_key = $sk)
     SELECT p.principal_key, p.kind, p.display_name, p.upn, p.is_external, g.role, g.role_rank,
            (SELECT count(*) FROM closure c WHERE c.group_key = p.principal_key) AS members
     FROM g JOIN principal p USING (principal_key) ORDER BY g.role_rank DESC, p.display_name`,
    { sk: securable.securable_key },
  );
  return { inheritedFrom: { kind: securable.kind, url: securable.url, unique: securable.distance === 0 && target.itemKey !== undefined }, principals };
}

export const accessWho = op({
  name: "access.who",
  summary: "Who has access to a site, folder or file (and where those permissions come from)",
  role: "reader",
  kind: "read",
  snapshot: true,
  input: z.object({ siteKey: siteKey().optional(), itemKey: itemKey().optional() }),
  async run(ctx, i) {
    if (!i.siteKey && !i.itemKey) throw new SodaError("VALIDATION", "Give siteKey or itemKey");
    return whoHasAccess(ctx, i);
  },
});

const groupKinds = "'group_m365', 'group_security', 'sp_group', 'claim'";
const groupName = "coalesce(p.display_name, p.email, p.ref)";

/**
 * Every place a set of principals has a grant, one row per place with the highest role (a direct grant wins a tie).
 * `idsSql` returns (pk, via): the principals to look for, and the group each came through (NULL = granted directly).
 */
async function reach(ctx: OpContext, idsSql: string, params: Record<string, unknown>, page: { cursor?: string; limit: number }) {
  const k = keyset({ expr: "lower(location)", dir: "asc" }, "row_id", page.cursor, page.limit);
  const rows = await ctx.sql(
    `WITH ids AS (${idsSql}), hits AS (
       SELECT s.securable_key, s.kind AS level, g.role, g.role_rank, ids.via IS NULL AS direct, coalesce(ids.via, 'Direct') AS via,
              CASE s.kind WHEN 'site' THEN st.title WHEN 'list' THEN st.title || ' › ' || d.name ELSE st.title || ' › ' || d.name || i.path END AS location,
              CASE s.kind WHEN 'site' THEN st.file_count WHEN 'list' THEN d.file_count ELSE coalesce(i.total_files, 1) END AS items,
              st.site_key, s.item_key
       FROM perm_grant g JOIN ids ON ids.pk = g.principal_key JOIN securable s USING (securable_key)
       JOIN site st ON st.site_key = s.site_key LEFT JOIN drive d ON d.drive_key = s.drive_key LEFT JOIN item i ON i.item_key = s.item_key
     ), best AS (
       SELECT *, row_number() OVER (PARTITION BY securable_key ORDER BY role_rank DESC, direct DESC, via) AS rn FROM hits
     )
     SELECT level, location, role, via, items, site_key, item_key, securable_key AS row_id, ${k.select}
     FROM best WHERE rn = 1${k.where} ORDER BY ${k.order} LIMIT $_limit`,
    { ...params, ...k.params },
  );
  return toPage(rows.map(({ row_id: _r, ...r }) => r), page.limit);
}

export const accessUser = op({
  name: "access.user",
  summary: "Everything one person can reach: sites, libraries, folders and files, and how (direct, group, everyone claim)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["level", "location", "role", "via", "items"],
  input: z.object({ principalKey: principalKey(), ...pageInput }),
  async run(ctx, i) {
    const [person] = await ctx.sql(`SELECT principal_key, kind, display_name, upn, email, is_external, account_enabled, last_sign_in FROM principal WHERE principal_key = $p`, { p: i.principalKey });
    if (!person) throw SodaError.notFound("Person");
    const page = await reach(
      ctx,
      `SELECT $p AS pk, NULL::VARCHAR AS via
       UNION ALL SELECT c.group_key, g.display_name FROM closure c JOIN principal g ON g.principal_key = c.group_key WHERE c.member_key = $p
       UNION ALL SELECT principal_key, display_name FROM principal
         WHERE kind = 'claim' AND (login_name = 'c:0(.s|true' OR (login_name LIKE 'c:0-.f|rolemanager|spo-grid-all-users%' AND NOT $ext))`,
      { p: i.principalKey, ext: !!person.is_external },
      i,
    );
    const [summary] = await ctx.sql(
      `WITH ids AS (SELECT $p AS pk UNION ALL SELECT group_key FROM closure WHERE member_key = $p)
       SELECT count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'site') AS sites,
              count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'list') AS libraries,
              count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'item') AS items
       FROM perm_grant g JOIN ids ON ids.pk = g.principal_key JOIN securable s USING (securable_key)`,
      { p: i.principalKey },
    );
    const [owned] = await ctx.sql(`SELECT count(*) AS files_created, coalesce(sum(size), 0) AS bytes_created FROM item WHERE created_by = $p AND NOT is_folder`, { p: i.principalKey });
    return { person, summary: { ...summary, ...owned }, ...page };
  },
});

export const accessGroup = op({
  name: "access.group",
  summary: "Everywhere one group has permissions: sites, libraries, folders and files, granted to it directly or through a group it belongs to",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["level", "location", "role", "via", "items"],
  input: z.object({ principalKey: principalKey().describe("Group key (from groups search)"), ...pageInput }),
  async run(ctx, i) {
    const [group] = await ctx.sql(
      `SELECT p.principal_key, p.kind, ${groupName} AS display_name, p.email, p.site_key, st.title AS site_title,
              CASE WHEN p.kind <> 'claim' THEN (SELECT count(*) FROM closure c JOIN principal m ON m.principal_key = c.member_key WHERE c.group_key = p.principal_key AND m.kind IN ('user', 'guest')) END AS members
       FROM principal p LEFT JOIN site st ON st.site_key = p.site_key WHERE p.principal_key = $p AND p.kind IN (${groupKinds})`,
      { p: i.principalKey },
    );
    if (!group) throw SodaError.notFound("Group");
    // The group itself, plus the groups it sits in: an Entra group usually gets its access as a member of a site's SharePoint group.
    const page = await reach(
      ctx,
      `SELECT $p AS pk, NULL::VARCHAR AS via
       UNION ALL SELECT c.group_key, coalesce(g.display_name, g.ref) FROM closure c JOIN principal g ON g.principal_key = c.group_key WHERE c.member_key = $p AND c.group_key <> $p`,
      { p: i.principalKey },
      i,
    );
    const [summary] = await ctx.sql(
      `WITH ids AS (SELECT $p AS pk UNION SELECT group_key FROM closure WHERE member_key = $p)
       SELECT count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'site') AS sites,
              count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'list') AS libraries,
              count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'item') AS items
       FROM perm_grant g JOIN ids ON ids.pk = g.principal_key JOIN securable s USING (securable_key)`,
      { p: i.principalKey },
    );
    return { group, summary, ...page };
  },
});

const linkSorts = {
  created: { expr: "coalesce(epoch_ms(l.created_at), 0)", dir: "desc" },
  expires: { expr: "coalesce(epoch_ms(l.expires_at), 9e15)", dir: "desc" },
  name: { expr: "lower(coalesce(it.name, st.title))", dir: "asc" },
  site: { expr: "lower(st.title)", dir: "asc" },
  scope: { expr: "CASE l.scope WHEN 'anonymous' THEN 3 WHEN 'organization' THEN 2 ELSE 1 END", dir: "desc" },
  type: { expr: "l.link_type", dir: "asc" },
  createdBy: { expr: "lower(coalesce(p.display_name, ''))", dir: "asc" },
  password: { expr: "CASE WHEN l.has_password THEN 1 ELSE 0 END", dir: "desc" },
  path: { expr: "lower(coalesce(it.path, ''))", dir: "asc" },
} satisfies Record<string, SortSpec>;

export const sharingLinks = op({
  name: "sharing.links",
  summary: "Sharing links by scope (Anyone / organization / specific people), with expiry and creator",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["scope", "link_type", "name", "site_title", "created_by", "created_at", "expires_at", "has_password"],
  input: z.object({
    scope: z.enum(["anonymous", "organization", "users"]).optional(),
    siteKey: siteKey().optional(),
    edit: bool().optional().describe("Only links that allow editing"),
    neverExpires: bool().optional().describe("Only links without an expiry date"),
    sort: z.enum(Object.keys(linkSorts) as [keyof typeof linkSorts]).optional(),
    dir: sortDir(),
    ...pageInput,
  }),
  async run(ctx, i) {
    const s = pickSort(linkSorts, i.sort, "created", i.dir);
    const k = keyset(s, "l.link_key", i.cursor, i.limit);
    const where = ["true"];
    if (i.scope) where.push("l.scope = $scope");
    if (i.siteKey) where.push("sc.site_key = $site");
    if (i.edit) where.push("l.link_type = 'edit'");
    if (i.neverExpires) where.push("l.expires_at IS NULL");
    const params = { scope: i.scope, site: i.siteKey, ...k.params };
    const rows = await ctx.sql(
      `SELECT l.link_key, l.scope, l.link_type, coalesce(it.name, st.title) AS name, it.item_key, it.path, st.site_key, st.title AS site_title,
              p.display_name AS created_by, l.created_at, l.expires_at, l.has_password, l.recipient_count, ${k.select}
       FROM sharing_link l JOIN securable sc USING (securable_key) JOIN site st ON st.site_key = sc.site_key
       LEFT JOIN item it ON it.item_key = sc.item_key LEFT JOIN principal p ON p.principal_key = l.created_by
       WHERE ${where.join(" AND ")}${k.where} ORDER BY ${k.order} LIMIT $_limit`,
      params,
    );
    const [{ total }] = (await ctx.sql(`SELECT count(*) AS total FROM sharing_link l JOIN securable sc USING (securable_key) WHERE ${where.join(" AND ")}`, params)) as [{ total: number }];
    return toPage(rows, i.limit, total);
  },
});

export const accessExternal = op({
  name: "access.external",
  summary: "External users (guests) and how much they can reach",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["principal_key", "display_name", "email", "last_sign_in", "sites", "items", "highest_role"],
  input: z.object({ limit: int().min(1).max(1000).default(100) }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `WITH ext AS (SELECT * FROM principal WHERE is_external AND kind IN ('guest', 'user', 'unknown')),
       reach AS (
         SELECT e.principal_key, g.securable_key, g.role, g.role_rank FROM ext e JOIN perm_grant g USING (principal_key)
         UNION ALL SELECT e.principal_key, g.securable_key, g.role, g.role_rank FROM ext e JOIN closure c ON c.member_key = e.principal_key JOIN perm_grant g ON g.principal_key = c.group_key)
       SELECT e.principal_key, e.display_name, e.email, e.upn, e.last_sign_in, e.account_enabled,
              count(DISTINCT s.site_key) AS sites, count(DISTINCT s.securable_key) FILTER (WHERE s.kind = 'item') AS items,
              arg_max(r.role, r.role_rank) AS highest_role
       FROM ext e LEFT JOIN reach r USING (principal_key) LEFT JOIN securable s USING (securable_key)
       GROUP BY ALL ORDER BY sites DESC, items DESC LIMIT $limit`,
      { limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});

export const accessBroken = op({
  name: "access.broken",
  summary: "Broken inheritance: where permissions are fragmented (objects with unique permissions per site/library)",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["site_key", "title", "library", "unique_objects", "deepest"],
  input: z.object({ siteKey: siteKey().optional(), limit: int().min(1).max(1000).default(50) }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `SELECT st.site_key, st.title, d.drive_key, d.name AS library, count(*) AS unique_objects, max(it.depth) AS deepest
       FROM securable s JOIN site st USING (site_key) LEFT JOIN drive d ON d.drive_key = s.drive_key LEFT JOIN item it ON it.item_key = s.item_key
       WHERE s.kind <> 'site' ${i.siteKey ? "AND s.site_key = $site" : ""}
       GROUP BY ALL ORDER BY unique_objects DESC LIMIT $limit`,
      { site: i.siteKey, limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});

export const accessEveryone = op({
  name: "access.everyone",
  summary: "Content open to the whole organization via 'Everyone' or 'Everyone except external users'",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["claim", "level", "location", "role"],
  input: z.object({ limit: int().min(1).max(1000).default(100) }),
  async run(ctx, i) {
    const items = await ctx.sql(
      `SELECT p.display_name AS claim, s.kind AS level,
              CASE s.kind WHEN 'site' THEN st.title WHEN 'list' THEN st.title || ' › ' || d.name ELSE st.title || ' › ' || d.name || it.path END AS location,
              g.role, st.site_key, s.item_key
       FROM perm_grant g JOIN principal p USING (principal_key) JOIN securable s USING (securable_key) JOIN site st ON st.site_key = s.site_key
       LEFT JOIN drive d ON d.drive_key = s.drive_key LEFT JOIN item it ON it.item_key = s.item_key
       WHERE p.kind = 'claim' ORDER BY st.title, s.kind LIMIT $limit`,
      { limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});

export const peopleSearch = op({
  name: "people.search",
  summary: "Find people and groups by name, email or UPN",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["principal_key", "kind", "display_name", "upn", "is_external", "account_enabled"],
  input: z.object({ q: z.string().min(1).max(200), limit: int().min(1).max(100).default(20) }),
  async run(ctx, i) {
    // Ranked for type-ahead: name starts with it, then a word in the name does, then the account, then anywhere.
    const q = i.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    const items = await ctx.sql(
      `SELECT principal_key, kind, display_name, upn, email, is_external, account_enabled, last_sign_in FROM principal
       WHERE lower(coalesce(display_name, '')) LIKE $any ESCAPE '\\' OR lower(coalesce(upn, '')) LIKE $any ESCAPE '\\' OR lower(coalesce(email, '')) LIKE $any ESCAPE '\\'
       ORDER BY CASE
                  WHEN lower(coalesce(display_name, '')) LIKE $start ESCAPE '\\' THEN 0
                  WHEN lower(coalesce(display_name, '')) LIKE $word ESCAPE '\\' THEN 1
                  WHEN lower(coalesce(upn, '')) LIKE $start ESCAPE '\\' OR lower(coalesce(email, '')) LIKE $start ESCAPE '\\' THEN 2
                  ELSE 3 END,
                (kind IN ('user', 'guest')) DESC, display_name
       LIMIT $limit`,
      { any: `%${q}%`, start: `${q}%`, word: `% ${q}%`, limit: i.limit },
    );
    return { items, nextCursor: null };
  },
});

export const groupsSearch = op({
  name: "groups.search",
  summary: "Find groups by name or email (Microsoft 365, security and SharePoint groups, and the Everyone claims); lists them all without q",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["principal_key", "kind", "display_name", "site_title", "email", "members"],
  input: z.object({
    q: z.string().max(200).optional().describe("Text in the group's name or email"),
    kind: z.enum(["m365", "security", "sharepoint", "everyone"]).optional().describe("Only this type of group"),
    ...pageInput,
  }),
  async run(ctx, i) {
    const q = (i.q ?? "").trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    const where = [`p.kind IN (${groupKinds})`, "coalesce(p.login_name, '') NOT ILIKE 'SharingLinks.%'"]; // those are sharing links, not groups
    if (q) where.push("(lower(coalesce(p.display_name, '')) LIKE $any ESCAPE '\\' OR lower(coalesce(p.email, '')) LIKE $any ESCAPE '\\')");
    if (i.kind) where.push("p.kind = $kind");
    const params = { ...(q ? { any: `%${q}%`, start: `${q}%`, word: `% ${q}%` } : {}), ...(i.kind ? { kind: { m365: "group_m365", security: "group_security", sharepoint: "sp_group", everyone: "claim" }[i.kind] } : {}) };
    // Same ranking as people.search, folded into one sortable string so pages can be fetched by cursor.
    const rank = q
      ? `CASE WHEN lower(${groupName}) LIKE $start ESCAPE '\\' THEN '0' WHEN lower(${groupName}) LIKE $word ESCAPE '\\' THEN '1' WHEN lower(coalesce(p.email, '')) LIKE $start ESCAPE '\\' THEN '2' ELSE '3' END`
      : "'0'";
    const k = keyset({ expr: "sort_name", dir: "asc" }, "principal_key", i.cursor, i.limit);
    const rows = await ctx.sql(
      `WITH g AS (
         SELECT p.principal_key, p.kind, ${groupName} AS display_name, p.email, p.site_key, ${rank} || left(lower(${groupName}), 60) AS sort_name
         FROM principal p WHERE ${where.join(" AND ")}
       ), page AS (
         SELECT *, ${k.select} FROM g WHERE true${k.where} ORDER BY ${k.order} LIMIT $_limit
       ), m AS (
         SELECT c.group_key, count(*) AS members FROM closure c JOIN page ON page.principal_key = c.group_key JOIN principal u ON u.principal_key = c.member_key
         WHERE u.kind IN ('user', 'guest') GROUP BY c.group_key
       )
       SELECT page.principal_key, page.kind, page.display_name, page.email, page.site_key, st.title AS site_title,
              CASE WHEN page.kind <> 'claim' THEN coalesce(m.members, 0) END AS members, page._sort, page._key
       FROM page LEFT JOIN m ON m.group_key = page.principal_key LEFT JOIN site st ON st.site_key = page.site_key ORDER BY page._sort, page._key`,
      { ...params, ...k.params },
    );
    const { start: _s, word: _w, ...filter } = params as Record<string, unknown>;
    const [{ total }] = (await ctx.sql(`SELECT count(*) AS total FROM principal p WHERE ${where.join(" AND ")}`, filter)) as [{ total: number }];
    return toPage(rows, i.limit, total);
  },
});

export const peopleDeparted = op({
  name: "people.departed",
  summary: "Disabled or long-inactive accounts that still have access or own content",
  role: "reader",
  kind: "read",
  snapshot: true,
  columns: ["principal_key", "display_name", "upn", "account_enabled", "last_sign_in", "grants", "files_created", "onedrive_bytes"],
  input: z.object({ days: int().min(7).optional().describe("Inactive threshold (default: settings)"), limit: int().min(1).max(1000).default(100) }),
  async run(ctx, i) {
    const days = i.days ?? (await ctx.meta.getSettings()).departedNoSignInDays;
    const items = await ctx.sql(
      `WITH d AS (SELECT * FROM principal WHERE kind = 'user' AND (account_enabled = false OR last_sign_in < now() - to_days($days)))
       SELECT d.principal_key, d.display_name, d.upn, d.account_enabled, d.last_sign_in,
              (SELECT count(*) FROM perm_grant g WHERE g.principal_key = d.principal_key)
                + (SELECT count(*) FROM perm_grant g JOIN closure c ON c.group_key = g.principal_key WHERE c.member_key = d.principal_key) AS grants,
              (SELECT count(*) FROM item it WHERE it.created_by = d.principal_key AND NOT it.is_folder) AS files_created,
              (SELECT sum(file_bytes) FROM site s WHERE s.owner_principal = d.principal_key AND s.kind = 'onedrive') AS onedrive_bytes
       FROM d ORDER BY onedrive_bytes DESC NULLS LAST, grants DESC LIMIT $limit`,
      { days, limit: i.limit },
    );
    return { days, items, nextCursor: null };
  },
});
