import { SodaError, type Logger } from "@soda/core";
import { GraphHttpError, type GraphClient } from "@soda/graph";
import type { PermissionPlan, SourceDrive, SourceGrant, SourceLink, SourceMembership, SourcePermissions, SourcePrincipal, SourceSecurable, SourceSite } from "./source.ts";

/**
 * Permissions for one site, read the cheap way (docs/dev/03 §5):
 *  1. Site and library role assignments + SharePoint groups — SharePoint REST.
 *  2. Which items have unique permissions — SharePoint REST, paging each library 5,000 items at a time
 *     and reading only `HasUniqueRoleAssignments`.
 *  3. Only for those items: Graph `/permissions` (20 per $batch) — direct grants and sharing links.
 *
 * Step 2 is the expensive one (every item in the tenant, and SharePoint throttles it hard). With a
 * PermissionPlan, a drive listed in `onlyItems` skips it: only the named items (ones Graph's delta
 * flagged as having sharing changes, plus ones that had unique permissions last time and changed)
 * are looked up by list item ID, and the engine keeps every other item's previous permissions.
 *
 * SharePoint logins are mapped to the Entra users and groups already listed, so grants line up with
 * the directory. Everything here is GET-only (GraphClient refuses anything else).
 *
 * App-only SharePoint REST needs certificate sign-in and the SharePoint (not Graph) application
 * permission Sites.FullControl.All to read role assignments.
 */

export interface PermissionContext {
  /** Lower-case UPN or mail → Entra object ID. */
  upnToId: Map<string, string>;
  /** Entra group ID → display name. */
  groupNames: Map<string, string>;
  /** M365 group ID → owner object IDs (for the "<group> Owners" claim SharePoint uses). */
  ownersByGroup: Map<string, string[]>;
  /** Consecutive sites where SharePoint refused us; after a few, stop trying and say why. */
  spDenials: number;
  spProblem: string | null;
}

interface SpPrincipal {
  Id: number;
  LoginName: string;
  Title?: string;
  PrincipalType: number; // 1 user, 2 distribution list, 4 security group, 8 SharePoint group
  Email?: string;
}
interface SpRoleAssignment {
  PrincipalId: number;
  Member: SpPrincipal;
  RoleDefinitionBindings: { Name: string; Hidden?: boolean }[];
}
interface SpGroup extends SpPrincipal {
  Users?: SpPrincipal[];
}
interface SpList {
  Id: string;
  Title: string;
  HasUniqueRoleAssignments: boolean;
  Hidden?: boolean;
  BaseTemplate?: number;
  RootFolder?: { ServerRelativeUrl: string };
}
interface SpListItem {
  Id: number;
  FileRef: string;
  HasUniqueRoleAssignments: boolean;
}
interface GraphIdentity {
  user?: { id?: string; displayName?: string; email?: string };
  group?: { id?: string; displayName?: string; email?: string };
  siteUser?: { id?: string; loginName?: string; displayName?: string; email?: string };
  siteGroup?: { id?: string; loginName?: string; displayName?: string };
  application?: { id?: string; displayName?: string };
}
interface GraphPermission {
  id: string;
  roles?: string[];
  link?: { scope?: string; type?: string; preventsDownload?: boolean };
  expirationDateTime?: string;
  hasPassword?: boolean;
  grantedToV2?: GraphIdentity;
  grantedToIdentitiesV2?: GraphIdentity[];
  inheritedFrom?: unknown;
}

const SKIP_ROLES = /^(limited access|web-only limited access|limited view|limited edit)$/i;
const DENIAL_LIMIT = 5;
const ITEM_PAGE = 5000;

/** Read one site's permissions. Throws (and the engine keeps the site's previous data) if it can't. */
export async function readSitePermissions(g: GraphClient, ctx: PermissionContext, site: SourceSite, drives: SourceDrive[], log: Logger, plan?: PermissionPlan): Promise<SourcePermissions> {
  if (ctx.spProblem) throw new SodaError("FORBIDDEN", ctx.spProblem);
  const out = new Builder(ctx, site);
  const base = site.url.replace(/\/$/, "");

  // 1. Site role assignments and SharePoint groups.
  let assignments: SpRoleAssignment[];
  try {
    assignments = await spAll<SpRoleAssignment>(g, `${base}/_api/web/roleassignments?$expand=Member,RoleDefinitionBindings`);
    ctx.spDenials = 0;
  } catch (e) {
    if (e instanceof GraphHttpError && (e.status === 401 || e.status === 403)) {
      if (++ctx.spDenials >= DENIAL_LIMIT) {
        ctx.spProblem =
          e.status === 401 && /app only|apponly/i.test(e.body)
            ? "SharePoint rejected the scanner's app-only token. SharePoint REST only accepts app-only tokens from certificate (or federated) sign-in, not client secrets."
            : "SharePoint refused to list permissions. Give the SODA Scanner app registration the SharePoint (not Microsoft Graph) application permission Sites.FullControl.All, with admin consent. SODA still only reads.";
        log.warn("permissions disabled for the rest of this scan", { reason: ctx.spProblem });
      }
    }
    throw e;
  }
  out.securable({ ref: site.ref, kind: "site", url: site.url });
  for (const a of assignments) out.grantsFromAssignment(site.ref, a);

  const groups = await spAll<SpGroup>(g, `${base}/_api/web/sitegroups?$expand=Users`).catch((e: unknown) => {
    log.debug("site groups unavailable", { site: site.url, err: e });
    return [] as SpGroup[];
  });
  for (const grp of groups) {
    if (isSharingLinkGroup(grp.Title) || /^Limited Access System Group/i.test(grp.Title ?? "")) continue;
    const ref = out.spGroup(grp);
    for (const u of grp.Users ?? []) {
      const m = out.principalFromSp(u);
      if (m) out.membership(ref, m);
    }
  }

  if (plan) out.checked = { fullDrives: [], items: [] };
  if (!drives.length) return out.result();

  // 2. Libraries: map SharePoint lists to Graph drives, then find unique lists and items.
  const listToDrive = new Map<string, SourceDrive>();
  try {
    for await (const page of g.pages<{ id: string; drive?: { id: string } }>(`/sites/${site.ref}/lists?$select=id&$expand=drive($select=id)&$top=200`)) {
      for (const l of page.value) {
        const d = l.drive?.id ? drives.find((x) => x.ref === l.drive!.id) : undefined;
        if (d) listToDrive.set(l.id.toLowerCase(), d);
      }
    }
  } catch (e) {
    log.debug("list→drive map via Graph failed; matching by URL", { site: site.url, err: e });
  }
  const lists = await spAll<SpList>(g, `${base}/_api/web/lists?$select=Id,Title,HasUniqueRoleAssignments,Hidden,BaseTemplate,RootFolder/ServerRelativeUrl&$expand=RootFolder`);
  const host = new URL(site.url).origin;
  for (const list of lists) {
    const root = list.RootFolder?.ServerRelativeUrl ?? "";
    const drive = listToDrive.get(list.Id.toLowerCase()) ?? drives.find((d) => d.webUrl && decodeURIComponent(new URL(d.webUrl).pathname).toLowerCase() === root.toLowerCase());
    if (!drive) continue; // not a document library we scan
    const listRef = `list:${drive.ref}`;
    if (list.HasUniqueRoleAssignments) {
      out.securable({ ref: listRef, kind: "list", driveRef: drive.ref, url: drive.webUrl });
      const la = await spAll<SpRoleAssignment>(g, `${base}/_api/web/lists(guid'${list.Id}')/roleassignments?$expand=Member,RoleDefinitionBindings`);
      for (const a of la) out.grantsFromAssignment(listRef, a);
    }

    // Items with unique permissions (folders and files). FileRef → path within the library.
    const unique: { rel: string; fileRef: string; itemRef?: string }[] = [];
    const keep = (it: SpListItem, itemRef?: string) => {
      if (!it.HasUniqueRoleAssignments) return;
      if (!it.FileRef.toLowerCase().startsWith(root.toLowerCase() + "/")) return;
      unique.push({ rel: it.FileRef.slice(root.length), fileRef: it.FileRef, itemRef });
    };
    const only = plan?.onlyItems.get(drive.ref);
    if (only) {
      for (const [itemRef, it] of await checkItems(g, base, list.Id, drive.ref, only)) {
        out.checked!.items.push({ driveRef: drive.ref, itemRef });
        if (it) keep(it, itemRef);
      }
    } else {
      out.checked?.fullDrives.push(drive.ref);
      for await (const page of spPages<SpListItem>(g, `${base}/_api/web/lists(guid'${list.Id}')/items?$select=Id,FileRef,HasUniqueRoleAssignments&$top=${ITEM_PAGE}`)) {
        for (const it of page) keep(it);
      }
    }
    if (!unique.length) continue;

    // 3. Graph permissions for just those items, 20 per batch.
    let failed = 0;
    for (let i = 0; i < unique.length; i += 20) {
      const chunk = unique.slice(i, i + 20);
      const res = await g.batch<{ value: GraphPermission[] }>(chunk.map((u) => `/drives/${drive.ref}/root:${encodePath(u.rel)}:/permissions`));
      res.forEach((r, k) => {
        const u = chunk[k]!;
        const sref = `item:${drive.ref}:${u.rel}`;
        out.securable({ ref: sref, kind: "item", driveRef: drive.ref, itemRef: u.itemRef, itemPath: u.rel, url: host + u.fileRef });
        if (r instanceof Error) {
          failed++;
          return;
        }
        for (const p of r.value ?? []) out.fromGraphPermission(sref, p);
      });
    }
    if (failed) log.warn("some item permissions couldn't be read", { site: site.url, library: list.Title, failed, of: unique.length });
  }
  return out.result();
}

/** Collects principals, grants, links and memberships, de-duplicated. */
class Builder {
  private principals = new Map<string, SourcePrincipal>();
  private memberships = new Map<string, SourceMembership>();
  private securables = new Map<string, SourceSecurable>();
  private grants = new Map<string, SourceGrant>();
  private links: SourceLink[] = [];
  checked?: SourcePermissions["checked"];

  constructor(
    private readonly ctx: PermissionContext,
    private readonly site: SourceSite,
  ) {}

  result(): SourcePermissions {
    return { principals: [...this.principals.values()], memberships: [...this.memberships.values()], securables: [...this.securables.values()], grants: [...this.grants.values()], links: this.links, ...(this.checked ? { checked: this.checked } : {}) };
  }

  securable(s: SourceSecurable) {
    this.securables.set(s.ref, s);
  }
  membership(groupRef: string, memberRef: string, isOwner = false) {
    this.memberships.set(`${groupRef}|${memberRef}`, { groupRef, memberRef, isOwner });
  }
  grant(securableRef: string, principalRef: string, role: string) {
    this.grants.set(`${securableRef}|${principalRef}|${role}`, { securableRef, principalRef, role });
  }
  private principal(p: SourcePrincipal): string {
    if (!this.principals.has(p.ref)) this.principals.set(p.ref, p);
    return p.ref;
  }

  grantsFromAssignment(securableRef: string, a: SpRoleAssignment) {
    const roles = a.RoleDefinitionBindings.filter((b) => !b.Hidden && !SKIP_ROLES.test(b.Name)).map((b) => b.Name);
    if (!roles.length) return;
    const ref = a.Member.PrincipalType === 8 ? this.spGroup(a.Member) : this.principalFromSp(a.Member);
    if (!ref) return;
    for (const r of roles) this.grant(securableRef, ref, r);
  }

  spGroup(grp: SpPrincipal): string {
    return this.principal({
      ref: `sp:${this.site.ref}:${grp.Id}`,
      kind: "sp_group",
      loginName: grp.LoginName,
      displayName: isSharingLinkGroup(grp.Title) ? sharingLinkGroupName(grp.Title!) : (grp.Title ?? grp.LoginName),
      isExternal: false,
      siteRef: this.site.ref,
    });
  }

  /** Map a SharePoint user/group/claim to a principal ref. Returns null for system accounts. */
  principalFromSp(m: SpPrincipal): string | null {
    const login = m.LoginName ?? "";
    if (m.PrincipalType === 8) return this.spGroup(m);
    if (/^SHAREPOINT\\system$/i.test(login) || /app@sharepoint$/i.test(login) || /^i:0#\.w\|/i.test(login)) return null;
    // Users: i:0#.f|membership|upn
    const user = /^i:0#\.f\|membership\|(.+)$/i.exec(login);
    if (user) return this.userRef(user[1]!.toLowerCase(), m.Title, m.Email, login);
    // Entra groups: c:0o.c|federateddirectoryclaimprovider|<id>[_o] (M365 members/owners), c:0t.c|tenant|<id> (security)
    const grp = /^c:0[ot]\.c\|(?:federateddirectoryclaimprovider|tenant)\|([0-9a-f-]{36})(_o)?$/i.exec(login);
    if (grp) {
      const id = grp[1]!.toLowerCase();
      if (grp[2]) {
        const ref = this.principal({ ref: `${id}_o`, kind: "group_m365", entraId: id, loginName: login, displayName: m.Title ?? `${this.ctx.groupNames.get(id) ?? "Group"} Owners`, isExternal: false });
        for (const o of this.ctx.ownersByGroup.get(id) ?? []) this.membership(ref, o, true);
        return ref;
      }
      return this.principal({ ref: id, kind: /federated/i.test(login) ? "group_m365" : "group_security", entraId: id, loginName: login, displayName: this.ctx.groupNames.get(id) ?? m.Title, isExternal: false });
    }
    // Special claims
    if (login === "c:0(.s|true") return this.principal({ ref: "claim:everyone", kind: "claim", loginName: login, displayName: "Everyone", isExternal: false });
    if (/spo-grid-all-users/i.test(login)) return this.principal({ ref: "claim:eeeu", kind: "claim", loginName: login, displayName: "Everyone except external users", isExternal: false });
    if (/^c:0/i.test(login)) return this.principal({ ref: `claim:${login}`, kind: "claim", loginName: login, displayName: m.Title ?? login, isExternal: false });
    // Apps
    if (/^i:0i\.t\|/i.test(login)) return this.principal({ ref: `sp:app:${login}`, kind: "app", loginName: login, displayName: m.Title ?? login, isExternal: false });
    if (m.Email) return this.userRef(m.Email.toLowerCase(), m.Title, m.Email, login);
    return login ? this.principal({ ref: `sp:${login}`, kind: "user", loginName: login, displayName: m.Title ?? login, isExternal: false }) : null;
  }

  /** A user by UPN: the Entra object when known, else a SharePoint-only principal (e.g. deleted user, old guest). */
  private userRef(upn: string, title?: string, email?: string, login?: string): string {
    const id = this.ctx.upnToId.get(upn);
    if (id) return id;
    const guest = upn.includes("#ext#");
    return this.principal({ ref: `sp:user:${upn}`, kind: guest ? "guest" : "user", upn, loginName: login, displayName: title ?? upn, email, isExternal: guest });
  }

  private identityRef(i: GraphIdentity | undefined): string | null {
    if (!i) return null;
    if (i.siteGroup?.id) {
      if (isSharingLinkGroup(i.siteGroup.displayName) || isSharingLinkGroup(i.siteGroup.loginName)) return null;
      return this.spGroup({ Id: Number(i.siteGroup.id), LoginName: i.siteGroup.loginName ?? "", Title: i.siteGroup.displayName, PrincipalType: 8 });
    }
    if (i.group?.id) {
      const id = i.group.id.toLowerCase();
      return this.principal({ ref: id, kind: "group_security", entraId: id, displayName: i.group.displayName ?? this.ctx.groupNames.get(id), email: i.group.email, isExternal: false });
    }
    if (i.siteUser?.loginName) return this.principalFromSp({ Id: Number(i.siteUser.id ?? 0), LoginName: i.siteUser.loginName, Title: i.siteUser.displayName, Email: i.siteUser.email, PrincipalType: 1 });
    if (i.user) {
      const id = i.user.id?.toLowerCase();
      if (id && /^[0-9a-f-]{36}$/.test(id)) return id;
      if (i.user.email) return this.userRef(i.user.email.toLowerCase(), i.user.displayName, i.user.email);
    }
    return null;
  }

  fromGraphPermission(securableRef: string, p: GraphPermission) {
    if (p.inheritedFrom) return;
    if (p.link) {
      const scope = p.link.scope === "anonymous" ? "anonymous" : p.link.scope === "organization" ? "organization" : p.link.scope === "users" ? "users" : null;
      if (!scope) return; // "existingAccess" links grant nothing new
      const type = p.link.type === "edit" ? "edit" : p.link.type === "review" ? "review" : p.link.type === "blocksDownload" || p.link.preventsDownload ? "blocksDownload" : "view";
      const recipients = (p.grantedToIdentitiesV2 ?? []).map((x) => this.identityRef(x)).filter((x): x is string => !!x);
      this.links.push({ securableRef, scope, type, expiresAt: p.expirationDateTime, hasPassword: p.hasPassword, recipientCount: scope === "users" ? recipients.length : undefined });
      // People named on a "specific people" link really have access: record it so it shows under People.
      if (scope === "users") for (const r of recipients) this.grant(securableRef, r, type === "edit" ? "Edit" : "Read");
      return;
    }
    const ref = this.identityRef(p.grantedToV2);
    if (!ref) return;
    for (const role of p.roles ?? []) this.grant(securableRef, ref, graphRole(role));
  }
}

function graphRole(r: string): string {
  const x = r.toLowerCase();
  if (x === "owner" || x === "sp.full control") return "Full Control";
  if (x === "write") return "Edit";
  if (x === "read") return "Read";
  return r.charAt(0).toUpperCase() + r.slice(1);
}

function isSharingLinkGroup(title: string | undefined | null): boolean {
  return !!title && /^SharingLinks\./i.test(title);
}
/** "SharingLinks.<guid>.OrganizationEdit.<guid>" → "Sharing link (organization, edit)" */
function sharingLinkGroupName(title: string): string {
  const kind = title.split(".")[2] ?? "";
  const scope = /^anonymous/i.test(kind) ? "anyone" : /^organization/i.test(kind) ? "organization" : "specific people";
  const can = /edit/i.test(kind) ? "edit" : /review/i.test(kind) ? "review" : "view";
  return `Sharing link (${scope}, ${can})`;
}

function encodePath(rel: string): string {
  return rel
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/'/g, "%27"))
    .join("/");
}

/**
 * Check named items (Graph IDs) for unique permissions without paging the library:
 * Graph gives each item's SharePoint list item ID (20 per $batch), then SharePoint REST reads
 * HasUniqueRoleAssignments for up to 30 IDs per call (ID is always indexed, so no list-view threshold).
 * Returns Graph ID → list item, or null if the item no longer exists. Items that couldn't be looked up
 * are left out, so the engine keeps their previous data.
 */
async function checkItems(g: GraphClient, base: string, listId: string, driveRef: string, itemRefs: string[]): Promise<Map<string, SpListItem | null>> {
  const out = new Map<string, SpListItem | null>();
  const byListId = new Map<number, string>();
  for (let i = 0; i < itemRefs.length; i += 20) {
    const chunk = itemRefs.slice(i, i + 20);
    const res = await g.batch<{ id: string; sharepointIds?: { listItemId?: string } }>(chunk.map((id) => `/drives/${driveRef}/items/${id}?$select=id,sharepointIds`));
    res.forEach((r, k) => {
      if (r instanceof GraphHttpError) {
        if (r.status === 404) out.set(chunk[k]!, null);
        return;
      }
      if (r instanceof Error) return;
      const n = Number(r.sharepointIds?.listItemId);
      if (Number.isInteger(n) && n > 0) byListId.set(n, chunk[k]!);
    });
  }
  const ids = [...byListId.keys()];
  for (let i = 0; i < ids.length; i += 30) {
    const filter = ids.slice(i, i + 30).map((n) => `Id eq ${n}`).join(" or ");
    const found = await spAll<SpListItem>(g, `${base}/_api/web/lists(guid'${listId}')/items?$select=Id,FileRef,HasUniqueRoleAssignments&$filter=${encodeURIComponent(filter)}`);
    const seen = new Set<number>();
    for (const it of found) {
      const ref = byListId.get(it.Id);
      if (!ref) continue;
      out.set(ref, it);
      seen.add(it.Id);
    }
    for (const n of ids.slice(i, i + 30)) if (!seen.has(n)) out.set(byListId.get(n)!, null);
  }
  return out;
}

/** SharePoint REST pages ("odata.nextLink" in nometadata responses). */
async function* spPages<T>(g: GraphClient, url: string): AsyncIterable<T[]> {
  let next: string | undefined = url;
  while (next) {
    const page: Record<string, unknown> = await g.get<Record<string, unknown>>(next);
    yield ((page.value as T[]) ?? []) as T[];
    next = (page["odata.nextLink"] ?? page["@odata.nextLink"]) as string | undefined;
  }
}
async function spAll<T>(g: GraphClient, url: string): Promise<T[]> {
  const all: T[] = [];
  for await (const p of spPages<T>(g, url)) all.push(...p);
  return all;
}
