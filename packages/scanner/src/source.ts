import type { ScanScope } from "@soda/core";

/**
 * Where scan data comes from. `GraphTenantSource` reads Microsoft 365; `SyntheticTenantSource`
 * generates a realistic fake tenant for tests and demos. The engine only sees this interface.
 * All `ref` values are the source's stable IDs (Graph IDs); the engine maps them to integer keys.
 */
export interface TenantSource {
  describe(): { authMode: "app" | "delegated" | "synthetic"; identity: string; tenant: string };
  principals(): AsyncIterable<SourcePrincipal>;
  memberships(): AsyncIterable<SourceMembership>;
  sites(scope: ScanScope): AsyncIterable<SourceSite>;
  drives(site: SourceSite): Promise<SourceDrive[]>;
  /**
   * Items of a drive. With a deltaLink the source may return only changes (`reset: false`);
   * otherwise (or if the link expired) it returns every item (`reset: true`).
   */
  items(drive: SourceDrive, deltaLink?: string): Promise<ItemListing>;
  /**
   * Permission objects for one site. Optional: sources without it skip the permissions depth.
   * With a plan, the source may check only the listed items of some drives (see PermissionPlan) and
   * say so in `checked`; a source that ignores the plan reads everything, which is always correct.
   */
  permissions?(site: SourceSite, drives: SourceDrive[], plan?: PermissionPlan): Promise<SourcePermissions>;
  counters(): { apiCalls: number; throttledSeconds: number };
}

/**
 * Incremental permissions. Site and library permissions are always re-read (a few calls per site).
 * For a drive in `onlyItems`, only those items (Graph IDs) are checked for unique permissions and the
 * engine keeps the previous data for every other item. Drives not listed are checked item by item in full.
 */
export interface PermissionPlan {
  onlyItems: Map<string, string[]>;
}

export interface ItemListing {
  reset: boolean;
  pages: AsyncIterable<SourceItem[]>;
  /** Available after `pages` is fully consumed. */
  deltaLink(): string | undefined;
}

export interface SourcePrincipal {
  ref: string; // Entra object ID, or SharePoint login name for SharePoint-only principals
  kind: "user" | "guest" | "group_m365" | "group_security" | "sp_group" | "claim" | "app";
  entraId?: string;
  loginName?: string;
  upn?: string;
  displayName?: string;
  email?: string;
  isExternal: boolean;
  accountEnabled?: boolean;
  lastSignIn?: string;
  siteRef?: string; // SharePoint groups belong to a site
}

export interface SourceMembership {
  groupRef: string;
  memberRef: string;
  isOwner: boolean;
}

export interface SourceSite {
  ref: string;
  url: string;
  title: string;
  /** subsite: `title` starts with its parent's title, and SharePoint counts its storage in the top-level site's figure. */
  kind: "team" | "communication" | "classic" | "onedrive" | "channel" | "other" | "subsite";
  template?: string;
  ownerRef?: string;
  groupId?: string;
  isTeams?: boolean;
  sensitivity?: string;
  sharingCap?: string;
  lockState?: string;
  createdAt?: string;
  lastActivity?: string;
  storageUsed?: number;
  storageQuota?: number;
  /** Its subsites couldn't be listed this time: the engine keeps the ones it knew about instead of dropping them. */
  subsitesUnread?: boolean;
  status?: "ok" | "access_denied" | "locked" | "error";
}

export interface SourceDrive {
  ref: string;
  siteRef: string;
  name: string;
  driveType?: string;
  webUrl?: string;
  quotaUsed?: number;
}

export interface SourceItem {
  ref: string;
  parentRef: string | null;
  isRoot?: boolean;
  name: string;
  isFolder: boolean;
  size: number;
  createdAt?: string;
  modifiedAt?: string;
  createdBy?: SourceUserRef;
  modifiedBy?: SourceUserRef;
  hash?: string;
  deleted?: boolean;
  /** Graph flagged a sharing or permission change on this item since the last delta. */
  sharingChanged?: boolean;
}

export interface SourceUserRef {
  ref: string;
  displayName?: string;
  email?: string;
}

export interface SourcePermissions {
  /** Extra principals seen only in SharePoint (SP groups, claims, old guests). */
  principals: SourcePrincipal[];
  memberships: SourceMembership[];
  securables: SourceSecurable[];
  grants: SourceGrant[];
  links: SourceLink[];
  /**
   * Set only when the source followed a PermissionPlan: the drives it checked in full, and the
   * items it checked (unique or not). Item permissions not covered here are kept from the last scan.
   */
  checked?: { fullDrives: string[]; items: { driveRef: string; itemRef: string }[] };
}

export interface SourceSecurable {
  ref: string; // site ref, "list:<driveRef>", or "item:<driveRef>:<itemRef or path>"
  kind: "site" | "list" | "item";
  driveRef?: string;
  /** The item's Graph ID… */
  itemRef?: string;
  /** …or its path within the library ("/Folder/file.docx"), when the source only knows that. */
  itemPath?: string;
  url?: string;
}

export interface SourceGrant {
  securableRef: string;
  principalRef: string;
  role: string; // "Full Control" | "Edit" | "Read" | …
}

export interface SourceLink {
  securableRef: string;
  scope: "anonymous" | "organization" | "users";
  type: "view" | "edit" | "review" | "blocksDownload";
  createdByRef?: string;
  createdAt?: string;
  expiresAt?: string;
  hasPassword?: boolean;
  recipientCount?: number;
}
