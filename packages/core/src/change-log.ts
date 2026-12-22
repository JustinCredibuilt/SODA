/**
 * The change log: what differs between one snapshot and the one it was built on.
 *
 * The scanner writes it with every scan. For scans made before change logs existed, the service derives it from
 * the two stored snapshots with the same SQL. Both sides provide the current snapshot's tables under their own
 * names and the earlier snapshot's as prev_<table>. Keys (site, drive, item, principal) are stable between
 * snapshots; securable and link keys are not, so those are matched on what they describe.
 */

export const changeCategories = ["site", "library", "folder", "file", "permission", "link", "member", "person"] as const;
export type ChangeCategory = (typeof changeCategories)[number];

export const changeActions = ["added", "deleted", "modified", "renamed", "moved", "changed", "granted", "revoked", "unique", "inherited", "enabled", "disabled"] as const;
export type ChangeAction = (typeof changeActions)[number];

export interface ChangeLogInfo {
  scanId: string;
  fromScanId: string;
  fromCreatedAt: string;
  rows: number;
  /** Both snapshots hold permission data and this scan read permissions. */
  permissionsCompared: boolean;
  /** Libraries read for the first time: their files are a starting point, not changes. */
  baselineLibraries: number;
  /** The same for sites that already existed at the scan before (e.g. subsites, once SODA started reading them). */
  baselineSites?: number;
}

/** Counts stored on the scan record, for the scan list. */
export interface ChangeCounts {
  added: number;
  modified: number;
  deleted: number;
  other: number;
}

export const changeLogPaths = {
  dir: (scanId: string) => `changes/${scanId}/`,
  info: (scanId: string) => `changes/${scanId}/info.json`,
  log: (scanId: string) => `changes/${scanId}/log.parquet`,
} as const;

/** Change logs are small, so they outlive the snapshots they were made from. */
export const CHANGE_LOGS_TO_KEEP = 100;

const UNREADABLE = `('locked', 'access_denied')`;
/** SharePoint adds "Limited Access" by itself wherever something below is shared; it isn't a change anyone made. */
const LIMITED_ACCESS_RANK = 10;

const securableId = "concat_ws(':', s.kind, s.site_key, coalesce(s.drive_key, 0), coalesce(s.item_key, 0))";
const linkText = (l: string) =>
  `concat_ws(', ', CASE ${l}.scope WHEN 'anonymous' THEN 'Anyone' WHEN 'organization' THEN 'Organization' ELSE 'Specific people' END, ${l}.link_type,
     CASE WHEN ${l}.expires_at IS NOT NULL THEN 'expires ' || strftime(${l}.expires_at, '%Y-%m-%d') ELSE 'never expires' END,
     CASE WHEN ${l}.has_password THEN 'password' END, CASE WHEN ${l}.recipient_count > 0 THEN ${l}.recipient_count || ' recipient(s)' END)`;
const linkSide = (p: string) => `
  SELECT ${securableId} AS sid, l.scope, coalesce(l.link_type, '') AS link_type, coalesce(epoch_ms(l.created_at), 0) AS created_ms, coalesce(l.created_by, 0) AS created_by,
         min(l.created_at) AS created_at, max(l.expires_at) AS expires_at, bool_or(coalesce(l.has_password, false)) AS has_password, sum(coalesce(l.recipient_count, 0)) AS recipient_count, count(*) AS n
  FROM ${p}sharing_link l JOIN ${p}securable s USING (securable_key) GROUP BY ALL`;
const grantSide = (p: string) => `
  SELECT ${securableId} AS sid, g.principal_key, string_agg(DISTINCT g.role, ', ' ORDER BY g.role) AS role
  FROM ${p}perm_grant g JOIN ${p}securable s USING (securable_key) WHERE g.role_rank > ${LIMITED_ACCESS_RANK} GROUP BY ALL`;
/** One "setting changed" row per site attribute. */
const siteSetting = (what: string, before: string, after: string, when = "true", action: ChangeAction = "changed") => `
  SELECT 'site' AS category, '${action}' AS action, false AS nested, c.site_key, '${what}' AS what, (${before})::VARCHAR AS before_value, (${after})::VARCHAR AS after_value
  FROM cl_site c JOIN prev_site p USING (site_key) JOIN site s USING (site_key)
  LEFT JOIN prev_principal po ON po.principal_key = p.owner_principal LEFT JOIN principal so ON so.principal_key = s.owner_principal
  WHERE c.state IN ('same', 'lost', 'back') AND (${before}) IS DISTINCT FROM (${after}) AND ${when}`;

/**
 * Statements that leave the change log in the temp table cl_log and its facts in cl_facts.
 * `permissionsRead`: whether the current scan read permissions (otherwise they were only carried over).
 * `prevAt`: when the earlier scan ran. Sites and libraries it didn't have but that are older than it aren't new, just
 * read for the first time.
 */
export function changeLogSql(o: { permissionsRead: boolean; prevAt: string }): string[] {
  const prevAt = `TIMESTAMP '${new Date(o.prevAt).toISOString().replace("T", " ").replace("Z", "")}'`;
  return [
    // A site that became locked or unreadable loses its contents from the snapshot. That's one change
    // ("Status: ok → locked"), not thousands of deleted files, so its contents aren't compared.
    `CREATE TEMP TABLE cl_site AS
     SELECT coalesce(s.site_key, p.site_key) AS site_key, coalesce(s.title, p.title, s.url, p.url) AS title, coalesce(s.url, p.url) AS url,
            CASE WHEN p.site_key IS NULL AND s.created_at < ${prevAt} THEN 'baseline' WHEN p.site_key IS NULL THEN 'new' WHEN s.site_key IS NULL THEN 'gone'
                 WHEN s.scan_status IN ${UNREADABLE} AND p.scan_status IN ${UNREADABLE} THEN 'unreadable'
                 WHEN s.scan_status IN ${UNREADABLE} THEN 'lost' WHEN p.scan_status IN ${UNREADABLE} THEN 'back' ELSE 'same' END AS state
     FROM site s FULL JOIN prev_site p ON p.site_key = s.site_key`,
    `CREATE TEMP TABLE cl_drive AS
     SELECT coalesce(d.drive_key, p.drive_key) AS drive_key, c.site_key, coalesce(d.name, p.name) AS name, c.state AS site_state,
            CASE WHEN p.drive_key IS NULL AND c.state = 'same' AND r.created_at < ${prevAt} THEN 'baseline' WHEN p.drive_key IS NULL THEN 'new' WHEN d.drive_key IS NULL THEN 'gone'
                 WHEN p.drive_key NOT IN (SELECT DISTINCT drive_key FROM prev_item) THEN 'baseline' ELSE 'same' END AS state
     FROM drive d LEFT JOIN item r ON r.item_key = d.root_key FULL JOIN prev_drive p ON p.drive_key = d.drive_key
     JOIN cl_site c ON c.site_key = coalesce(d.site_key, p.site_key) WHERE c.state IN ('same', 'new', 'gone')`,
    `CREATE TEMP TABLE cl_item AS
     SELECT coalesce(i.item_key, p.item_key) AS item_key, coalesce(i.site_key, p.site_key) AS site_key, coalesce(i.drive_key, p.drive_key) AS drive_key,
            coalesce(i.is_folder, p.is_folder) AS is_folder, coalesce(i.name, p.name) AS name, coalesce(i.path, p.path) AS path, coalesce(i.ext, p.ext) AS ext,
            p.name AS old_name, p.path AS old_path, p.size AS old_size, i.size AS new_size, i.created_at, i.modified_at, p.modified_at AS old_modified_at,
            i.created_by, i.modified_by, coalesce(i.total_files, p.total_files) AS total_files, coalesce(i.parent_key, p.parent_key) AS parent_key,
            (p.item_key IS NULL) AS is_new, (i.item_key IS NULL) AS is_gone,
            coalesce(p.name <> i.name, false) AS renamed, coalesce(p.parent_key <> i.parent_key, false) AS moved,
            coalesce(p.item_key IS NOT NULL AND NOT i.is_folder AND (i.size <> p.size OR i.modified_at IS DISTINCT FROM p.modified_at OR coalesce(i.quick_xor_hash <> p.quick_xor_hash, false)), false) AS modified
     FROM (SELECT * FROM item WHERE parent_key IS NOT NULL) i
     FULL JOIN (SELECT * FROM prev_item WHERE parent_key IS NOT NULL) p ON p.item_key = i.item_key
     WHERE p.item_key IS NULL OR i.item_key IS NULL OR p.name <> i.name OR p.parent_key <> i.parent_key
        OR (NOT i.is_folder AND (i.size <> p.size OR i.modified_at IS DISTINCT FROM p.modified_at OR coalesce(i.quick_xor_hash <> p.quick_xor_hash, false)))`,
    `DELETE FROM cl_item WHERE drive_key NOT IN (SELECT drive_key FROM cl_drive WHERE state <> 'baseline')`,
    // "Nested": the folder, library or site around it was added or deleted too, so the outer row already tells the story.
    `CREATE TEMP TABLE cl_item_rows AS
     WITH x AS (
       SELECT c.*, CASE WHEN c.is_new THEN NOT EXISTS (SELECT 1 FROM prev_item q WHERE q.item_key = c.parent_key)
                        WHEN c.is_gone THEN NOT EXISTS (SELECT 1 FROM item q WHERE q.item_key = c.parent_key) ELSE false END AS nested FROM cl_item c)
     SELECT 'added' AS action, x.*, NULL::VARCHAR AS before_value, NULL::VARCHAR AS after_value, created_at AS changed_at, created_by AS by_key FROM x WHERE is_new
     UNION ALL SELECT 'deleted', x.*, NULL, NULL, old_modified_at, NULL FROM x WHERE is_gone
     UNION ALL SELECT 'renamed', x.*, old_name, name, NULL, NULL FROM x WHERE renamed AND NOT moved
     UNION ALL SELECT 'moved', x.*, old_path, path, NULL, NULL FROM x WHERE moved
     UNION ALL SELECT 'modified', x.*, NULL, NULL, modified_at, modified_by FROM x WHERE modified`,

    // Permissions are comparable for sites whose permissions are in both snapshots.
    `CREATE TEMP TABLE cl_perm_site AS
     SELECT site_key FROM cl_site WHERE state = 'same' AND ${o.permissionsRead ? "true" : "false"}
       AND site_key IN (SELECT site_key FROM prev_securable WHERE kind = 'site') AND site_key IN (SELECT site_key FROM securable WHERE kind = 'site')`,
    `CREATE TEMP TABLE cl_sec AS
     SELECT sid, any_value(kind) AS kind, any_value(site_key) AS site_key, any_value(drive_key) AS drive_key, any_value(item_key) AS item_key, bool_or(was) AS was, bool_or(now) AS now FROM (
       SELECT ${securableId} AS sid, s.kind, s.site_key, s.drive_key, s.item_key, true AS was, false AS now FROM prev_securable s
       UNION ALL SELECT ${securableId}, s.kind, s.site_key, s.drive_key, s.item_key, false, true FROM securable s)
     WHERE site_key IN (SELECT site_key FROM cl_perm_site) AND coalesce(drive_key, 0) NOT IN (SELECT drive_key FROM cl_drive WHERE state = 'baseline') GROUP BY sid`,
    `CREATE TEMP TABLE cl_target AS
     SELECT s.*, coalesce(i.name, pi.name, d.name, c.title) AS name, coalesce(i.path, pi.path) AS path, coalesce(i.ext, pi.ext) AS ext,
            (s.item_key IS NOT NULL AND i.item_key IS NULL) OR (s.drive_key IS NOT NULL AND coalesce(d.state, 'gone') = 'gone') AS target_gone
     FROM cl_sec s JOIN cl_site c USING (site_key) LEFT JOIN cl_drive d ON d.drive_key = s.drive_key
     LEFT JOIN item i ON i.item_key = s.item_key LEFT JOIN prev_item pi ON pi.item_key = s.item_key`,
    `CREATE TEMP TABLE cl_grant AS
     SELECT coalesce(g.sid, p.sid) AS sid, coalesce(g.principal_key, p.principal_key) AS principal_key, p.role AS old_role, g.role AS new_role
     FROM (${grantSide("")}) g FULL JOIN (${grantSide("prev_")}) p ON p.sid = g.sid AND p.principal_key = g.principal_key
     WHERE g.role IS DISTINCT FROM p.role`,
    `CREATE TEMP TABLE cl_link AS
     SELECT coalesce(l.sid, p.sid) AS sid, coalesce(l.created_at, p.created_at) AS created_at, coalesce(l.created_by, p.created_by) AS created_by,
            CASE WHEN coalesce(l.n, 0) > coalesce(p.n, 0) THEN 'added' WHEN coalesce(l.n, 0) < coalesce(p.n, 0) THEN 'deleted' ELSE 'changed' END AS action,
            CASE WHEN p.sid IS NOT NULL THEN ${linkText("p")} END AS before_value, CASE WHEN l.sid IS NOT NULL THEN ${linkText("l")} END AS after_value
     FROM (${linkSide("")}) l FULL JOIN (${linkSide("prev_")}) p
       ON p.sid = l.sid AND p.scope = l.scope AND p.link_type = l.link_type AND p.created_ms = l.created_ms AND p.created_by = l.created_by
     WHERE l.sid IS NULL OR p.sid IS NULL OR l.n <> p.n OR l.expires_at IS DISTINCT FROM p.expires_at OR l.has_password <> p.has_password OR l.recipient_count <> p.recipient_count`,
    // Groups known to both snapshots. SharePoint groups follow their site's permissions; directory groups are read every scan.
    `CREATE TEMP TABLE cl_member AS
     SELECT coalesce(m.group_key, p.group_key) AS group_key, coalesce(m.member_key, p.member_key) AS member_key, p.is_owner AS was_owner, m.is_owner AS now_owner
     FROM membership m FULL JOIN prev_membership p ON p.group_key = m.group_key AND p.member_key = m.member_key
     WHERE m.is_owner IS DISTINCT FROM p.is_owner`,
    `DELETE FROM cl_member WHERE group_key NOT IN (
       SELECT g.principal_key FROM principal g JOIN prev_principal pg ON pg.principal_key = g.principal_key
       WHERE (g.kind = 'sp_group' AND g.site_key IN (SELECT site_key FROM cl_perm_site))
          OR (g.kind <> 'sp_group' AND EXISTS (SELECT 1 FROM prev_membership x JOIN prev_principal y ON y.principal_key = x.group_key WHERE y.kind <> 'sp_group')))`,

    `CREATE TEMP TABLE cl_log AS
     WITH raw AS (
       SELECT CASE WHEN is_folder THEN 'folder' ELSE 'file' END AS category, action, nested, site_key, drive_key, item_key, name, path, ext, NULL::VARCHAR AS what,
              NULL::INTEGER AS principal_key, before_value, after_value,
              CASE WHEN action IN ('deleted', 'modified') THEN old_size END AS size_before, CASE WHEN action IN ('added', 'modified') THEN new_size END AS size_after,
              CASE WHEN is_folder THEN total_files END AS files, changed_at, by_key
       FROM cl_item_rows
       UNION ALL
       SELECT 'site', CASE c.state WHEN 'new' THEN 'added' ELSE 'deleted' END, false, c.site_key, NULL, NULL, c.title, c.url, NULL, NULL, NULL, NULL, NULL,
              p.storage_used, s.storage_used, coalesce(s.file_count, p.file_count), s.created_at, NULL
       FROM cl_site c LEFT JOIN site s USING (site_key) LEFT JOIN prev_site p ON p.site_key = c.site_key WHERE c.state IN ('new', 'gone')
       UNION ALL
       SELECT x.category, x.action, x.nested, x.site_key, NULL, NULL, c.title, c.url, NULL, x.what, NULL, x.before_value, x.after_value, NULL, NULL, NULL, NULL, NULL FROM (
         ${[
           siteSetting("Title", "p.title", "s.title", "true", "renamed"),
           siteSetting("URL", "p.url", "s.url"),
           siteSetting("Status", "p.scan_status", "s.scan_status"),
           siteSetting("Owner", "coalesce(po.display_name, po.upn)", "coalesce(so.display_name, so.upn)", "p.owner_principal IS DISTINCT FROM s.owner_principal"),
           siteSetting("Owner count", "p.owner_count", "s.owner_count", "p.site_key IN (SELECT site_key FROM cl_perm_site) AND (p.owner_count = 0 OR s.owner_count = 0)"),
           siteSetting("External sharing", "p.sharing_cap", "s.sharing_cap", "p.sharing_cap IS NOT NULL AND s.sharing_cap IS NOT NULL"),
           siteSetting("Sensitivity label", "p.sensitivity", "s.sensitivity"),
         ].join("\nUNION ALL")}
       ) x JOIN cl_site c ON c.site_key = x.site_key
       UNION ALL
       SELECT 'library', CASE c.state WHEN 'new' THEN 'added' WHEN 'gone' THEN 'deleted' ELSE 'renamed' END, c.site_state <> 'same', c.site_key, c.drive_key, NULL, c.name, coalesce(d.web_url, p.web_url), NULL, NULL, NULL,
              CASE WHEN c.state IN ('same', 'baseline') THEN p.name END, CASE WHEN c.state IN ('same', 'baseline') THEN d.name END,
              CASE WHEN c.state = 'gone' THEN p.file_bytes END, CASE WHEN c.state = 'new' THEN d.file_bytes END, CASE WHEN c.state IN ('new', 'gone') THEN coalesce(d.file_count, p.file_count) END, NULL, NULL
       FROM cl_drive c LEFT JOIN drive d ON d.drive_key = c.drive_key LEFT JOIN prev_drive p ON p.drive_key = c.drive_key
       WHERE c.state IN ('new', 'gone') OR d.name <> p.name
       UNION ALL
       SELECT 'permission', CASE WHEN t.now THEN 'unique' ELSE 'inherited' END, t.target_gone, t.site_key, t.drive_key, t.item_key, t.name, t.path, t.ext, NULL, NULL,
              CASE WHEN t.now THEN 'Inherited' ELSE 'Unique permissions' END, CASE WHEN t.now THEN 'Unique permissions' ELSE 'Inherited' END, NULL, NULL, NULL, NULL, NULL
       FROM cl_target t WHERE t.was <> t.now
       UNION ALL
       SELECT 'permission', CASE WHEN g.old_role IS NULL THEN 'granted' WHEN g.new_role IS NULL THEN 'revoked' ELSE 'changed' END, t.was <> t.now OR t.target_gone,
              t.site_key, t.drive_key, t.item_key, t.name, t.path, t.ext, NULL, g.principal_key, g.old_role, g.new_role, NULL, NULL, NULL, NULL, NULL
       FROM cl_grant g JOIN cl_target t USING (sid)
       UNION ALL
       SELECT 'link', l.action, t.target_gone, t.site_key, t.drive_key, t.item_key, t.name, t.path, t.ext, NULL, NULL,
              CASE WHEN l.action <> 'added' THEN l.before_value END, CASE WHEN l.action <> 'deleted' THEN l.after_value END, NULL, NULL, NULL, l.created_at, nullif(l.created_by, 0)
       FROM cl_link l JOIN cl_target t USING (sid)
       UNION ALL
       SELECT 'member', CASE WHEN m.was_owner IS NULL THEN 'added' WHEN m.now_owner IS NULL THEN 'deleted' ELSE 'changed' END, false,
              coalesce(g.site_key, (SELECT min(s.site_key) FROM site s WHERE s.group_id = g.ref)), NULL, NULL, coalesce(g.display_name, g.ref), NULL, NULL, NULL, m.member_key,
              CASE WHEN m.was_owner THEN 'Owner' WHEN NOT m.was_owner THEN 'Member' END, CASE WHEN m.now_owner THEN 'Owner' WHEN NOT m.now_owner THEN 'Member' END, NULL, NULL, NULL, NULL, NULL
       FROM cl_member m JOIN principal g ON g.principal_key = m.group_key
       UNION ALL
       SELECT 'person', CASE WHEN n.account_enabled THEN 'enabled' ELSE 'disabled' END, false, NULL, NULL, NULL, coalesce(n.display_name, n.upn, n.ref), n.upn, NULL, NULL, n.principal_key,
              CASE WHEN p.account_enabled THEN 'Enabled' ELSE 'Disabled' END, CASE WHEN n.account_enabled THEN 'Enabled' ELSE 'Disabled' END, NULL, NULL, NULL, NULL, NULL
       FROM principal n JOIN prev_principal p ON p.principal_key = n.principal_key WHERE n.kind IN ('user', 'guest') AND n.account_enabled <> p.account_enabled
       UNION ALL
       -- account_enabled is only known for people read from the directory, not for names picked up from files or permissions
       SELECT 'person', 'added', false, NULL, NULL, NULL, coalesce(n.display_name, n.upn, n.ref), n.upn, NULL, NULL, n.principal_key, NULL, 'Guest', NULL, NULL, NULL, NULL, NULL
       FROM principal n WHERE n.kind = 'guest' AND n.account_enabled IS NOT NULL AND n.principal_key NOT IN (SELECT principal_key FROM prev_principal)
         AND EXISTS (SELECT 1 FROM prev_principal WHERE account_enabled IS NOT NULL)
     )
     SELECT row_number() OVER (ORDER BY lower(coalesce(c.title, '')), r.category = 'site' DESC, r.path NULLS FIRST, r.category, r.action, r.principal_key)::BIGINT AS change_key,
            r.category, r.action, r.nested, r.site_key, c.title AS site_title, r.drive_key, dr.name AS library, r.item_key, r.name, r.path, r.ext, r.what,
            r.principal_key, coalesce(pn.display_name, pn.upn, pp.display_name, pp.upn, pn.ref, pp.ref) AS principal, r.before_value, r.after_value, r.size_before, r.size_after,
            (coalesce(r.size_after, 0) - coalesce(r.size_before, 0))::BIGINT AS delta_bytes, r.files, r.changed_at, coalesce(b.display_name, b.upn) AS by_name
     FROM raw r LEFT JOIN cl_site c ON c.site_key = r.site_key LEFT JOIN cl_drive dr ON dr.drive_key = r.drive_key
     LEFT JOIN principal pn ON pn.principal_key = r.principal_key LEFT JOIN prev_principal pp ON pp.principal_key = r.principal_key LEFT JOIN principal b ON b.principal_key = r.by_key`,
    `CREATE TEMP TABLE cl_facts AS SELECT
       (SELECT count(*) FROM cl_log) AS n, (SELECT count(*) FROM cl_perm_site) AS perm_sites, (SELECT count(*) FROM cl_drive WHERE state = 'baseline') AS baseline_drives,
       (SELECT count(*) FROM cl_site WHERE state = 'baseline') AS baseline_sites,
       (SELECT count(*) FROM cl_log WHERE category = 'file' AND action = 'added') AS added, (SELECT count(*) FROM cl_log WHERE category = 'file' AND action = 'modified') AS modified,
       (SELECT count(*) FROM cl_log WHERE category = 'file' AND action = 'deleted') AS deleted,
       (SELECT count(*) FROM cl_log WHERE NOT nested AND NOT (category = 'file' AND action IN ('added', 'modified', 'deleted'))) AS other`,
  ];
}

export interface ChangeFacts {
  n: number;
  perm_sites: number;
  baseline_drives: number;
  baseline_sites: number;
  added: number;
  modified: number;
  deleted: number;
  other: number;
}

export const changeLogExportSql = (file: string) => `COPY (SELECT * FROM cl_log ORDER BY change_key) TO '${file.replaceAll("'", "''")}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 100000)`;

/** Age buckets for "last modified", relative to the scan. `days` is the oldest age in the bucket; the last one is open-ended. */
export const ageBuckets = [
  { id: "30d", label: "<30 d", days: 30 },
  { id: "6m", label: "<6 m", days: 182 },
  { id: "1y", label: "<1 y", days: 365 },
  { id: "2y", label: "1–2 y", days: 730 },
  { id: "3y", label: "2–3 y", days: 1095 },
  { id: "older", label: ">3 y", days: null },
] as const;
export type AgeBucketId = (typeof ageBuckets)[number]["id"];
export const ageBucketIds = ageBuckets.map((b) => b.id) as [AgeBucketId, ...AgeBucketId[]];
