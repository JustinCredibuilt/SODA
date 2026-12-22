/**
 * Snapshot tables. The scanner builds these in a DuckDB working database and exports each
 * as one Parquet file; the query layer opens them as views with the same names.
 * Logical model: docs/dev/04-data-model.md. Bump SNAPSHOT_SCHEMA_VERSION (domain.ts) on change.
 */
export interface SnapshotTable {
  name: string;
  /** DuckDB column definitions. */
  columns: string;
  /** Sort order on export — chosen so row-group statistics prune common queries. */
  orderBy: string;
}

export const snapshotTables: SnapshotTable[] = [
  {
    name: "site",
    columns: `
      site_key INTEGER NOT NULL, graph_id VARCHAR NOT NULL, url VARCHAR NOT NULL, title VARCHAR,
      kind VARCHAR NOT NULL,            -- team | communication | classic | onedrive | channel | other | subsite
      template VARCHAR, owner_principal INTEGER, group_id VARCHAR, is_teams BOOLEAN,
      sensitivity VARCHAR, sharing_cap VARCHAR, lock_state VARCHAR,
      created_at TIMESTAMP, last_activity TIMESTAMP,
      storage_used BIGINT, storage_quota BIGINT, -- top-level sites: SharePoint's figure, subsites included. Subsites: their files, so leave them out of sums
      drive_count INTEGER, file_count BIGINT, folder_count BIGINT, file_bytes BIGINT,
      stale_files BIGINT, stale_bytes BIGINT,
      unique_perm_objects INTEGER, anyone_links INTEGER, org_links INTEGER,
      external_principals INTEGER, owner_count INTEGER,
      scan_status VARCHAR               -- ok | access_denied | locked | partial | error
    `,
    orderBy: "site_key",
  },
  {
    name: "drive",
    columns: `
      drive_key INTEGER NOT NULL, site_key INTEGER NOT NULL, graph_id VARCHAR NOT NULL,
      name VARCHAR NOT NULL, drive_type VARCHAR, web_url VARCHAR, root_key BIGINT,
      file_count BIGINT, folder_count BIGINT, file_bytes BIGINT, quota_used BIGINT
    `,
    orderBy: "site_key, drive_key",
  },
  {
    name: "item",
    columns: `
      item_key BIGINT NOT NULL, drive_key INTEGER NOT NULL, site_key INTEGER NOT NULL,
      parent_key BIGINT, graph_id VARCHAR NOT NULL, name VARCHAR NOT NULL, name_lc VARCHAR NOT NULL,
      ext VARCHAR, is_folder BOOLEAN NOT NULL, depth SMALLINT NOT NULL, path VARCHAR NOT NULL,
      size BIGINT NOT NULL, created_at TIMESTAMP, modified_at TIMESTAMP,
      created_by INTEGER, modified_by INTEGER,
      total_files BIGINT, total_bytes BIGINT,
      has_unique_perms BOOLEAN NOT NULL, share_scope TINYINT NOT NULL, -- 0 none 1 specific 2 org 3 anyone
      quick_xor_hash VARCHAR, first_seen_scan VARCHAR
    `,
    orderBy: "drive_key, parent_key, is_folder DESC, size DESC",
  },
  {
    name: "principal",
    columns: `
      principal_key INTEGER NOT NULL, ref VARCHAR NOT NULL,
      kind VARCHAR NOT NULL,            -- user | guest | group_m365 | group_security | sp_group | claim | app | unknown
      entra_id VARCHAR, login_name VARCHAR, upn VARCHAR, display_name VARCHAR, email VARCHAR,
      is_external BOOLEAN NOT NULL, account_enabled BOOLEAN, last_sign_in TIMESTAMP,
      site_key INTEGER
    `,
    orderBy: "principal_key",
  },
  {
    name: "membership",
    columns: `group_key INTEGER NOT NULL, member_key INTEGER NOT NULL, is_owner BOOLEAN NOT NULL`,
    orderBy: "group_key, member_key",
  },
  {
    name: "closure",
    columns: `group_key INTEGER NOT NULL, member_key INTEGER NOT NULL`,
    orderBy: "member_key, group_key",
  },
  {
    name: "securable",
    columns: `
      securable_key BIGINT NOT NULL, kind VARCHAR NOT NULL, -- site | list | item
      site_key INTEGER NOT NULL, drive_key INTEGER, item_key BIGINT, url VARCHAR
    `,
    orderBy: "securable_key",
  },
  {
    name: "perm_grant",
    columns: `securable_key BIGINT NOT NULL, principal_key INTEGER NOT NULL, role VARCHAR NOT NULL, role_rank SMALLINT NOT NULL`,
    orderBy: "principal_key, securable_key",
  },
  {
    name: "sharing_link",
    columns: `
      link_key BIGINT NOT NULL, securable_key BIGINT NOT NULL,
      scope VARCHAR NOT NULL,           -- anonymous | organization | users
      link_type VARCHAR, created_by INTEGER, created_at TIMESTAMP, expires_at TIMESTAMP,
      has_password BOOLEAN, recipient_count INTEGER
    `,
    orderBy: "scope, securable_key",
  },
  {
    name: "agg_filetype",
    columns: `site_key INTEGER NOT NULL, ext VARCHAR, files BIGINT NOT NULL, bytes BIGINT NOT NULL`,
    orderBy: "site_key, bytes DESC",
  },
  {
    name: "agg_age",
    columns: `site_key INTEGER NOT NULL, bucket VARCHAR NOT NULL, bucket_order TINYINT NOT NULL, files BIGINT NOT NULL, bytes BIGINT NOT NULL`,
    orderBy: "site_key, bucket_order",
  },
];

/** Graph site IDs are "host,site collection,web": the first two parts are shared by a site and its subsites. */
export const siteCollectionSql = (id: string) => `(split_part(${id}, ',', 1) || ',' || split_part(${id}, ',', 2))`;

/** Accumulates across scans (rewritten each scan): lake/trends/site_stats.parquet */
export const trendsTable: SnapshotTable = {
  name: "site_stats",
  columns: `
    scan_id VARCHAR NOT NULL, scanned_at TIMESTAMP NOT NULL, site_key INTEGER NOT NULL,
    storage_used BIGINT, -- NULL for subsites (already in the top-level site's figure), so sums are right
    file_count BIGINT, file_bytes BIGINT, anyone_links INTEGER, external_principals INTEGER
  `,
  orderBy: "site_key, scanned_at",
};

/** SharePoint permission levels ranked for "highest access" comparisons. */
export const roleRanks: Record<string, number> = {
  "Full Control": 100,
  Owner: 100,
  Design: 80,
  Edit: 70,
  Contribute: 60,
  Write: 60,
  Read: 40,
  "Restricted View": 30,
  View: 30,
  "Limited Access": 10,
};

export const snapshotPaths = {
  snapshotDir: (scanId: string) => `scans/${scanId}`,
  manifest: (scanId: string) => `scans/${scanId}/manifest.json`,
  tableFile: (scanId: string, table: string) => `scans/${scanId}/${table}.parquet`,
  trends: "trends/site_stats.parquet",
} as const;
