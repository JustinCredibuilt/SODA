import type { Logger, ScanScope, ScannerAuth } from "@soda/core";
import { GraphClient, GraphHttpError } from "@soda/graph";
import type { ItemListing, PermissionPlan, SourceDrive, SourceItem, SourceMembership, SourcePrincipal, SourceSite, TenantSource } from "./source.ts";
import { readSitePermissions, type PermissionContext } from "./sharepoint-permissions.ts";

interface GraphUser {
  id: string;
  displayName?: string;
  userPrincipalName?: string;
  mail?: string;
  userType?: string;
  accountEnabled?: boolean;
  signInActivity?: { lastSignInDateTime?: string; lastSuccessfulSignInDateTime?: string };
}
interface GraphGroup {
  id: string;
  displayName?: string;
  mail?: string;
  groupTypes?: string[];
  securityEnabled?: boolean;
  resourceProvisioningOptions?: string[];
}
interface GraphSite {
  id: string;
  webUrl: string;
  displayName?: string;
  name?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  isPersonalSite?: boolean;
}
interface GraphDrive {
  id: string;
  name: string;
  driveType?: string;
  webUrl?: string;
  quota?: { used?: number; total?: number };
  owner?: { user?: { id?: string } };
}
interface GraphDriveItem {
  id: string;
  name?: string;
  size?: number;
  root?: object;
  folder?: object;
  file?: { hashes?: { quickXorHash?: string } };
  deleted?: object;
  parentReference?: { id?: string };
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  createdBy?: { user?: { id?: string; displayName?: string; email?: string } };
  lastModifiedBy?: { user?: { id?: string; displayName?: string; email?: string } };
  "@microsoft.graph.sharedChanged"?: string | boolean;
}

export interface GraphSourceOptions {
  auth: ScannerAuth;
  logger: Logger;
  tenantName: string; // "contoso" in contoso.sharepoint.com
  concurrency?: number;
  /** Tests inject a fake Graph. */
  fetchImpl?: typeof fetch;
}

const DELTA_SELECT = "id,name,size,root,folder,file,deleted,parentReference,createdDateTime,lastModifiedDateTime,createdBy,lastModifiedBy";

/**
 * Reads a Microsoft 365 tenant through Microsoft Graph (structure and content) and, for the permissions
 * depth, SharePoint REST plus Graph item permissions (see sharepoint-permissions.ts).
 */
export class GraphTenantSource implements TenantSource {
  private readonly g: GraphClient;
  private groupSites = new Map<string, { groupId: string; isTeams: boolean }>();
  /** Filled while listing principals and memberships; used to map SharePoint logins to Entra objects. */
  private readonly perm: PermissionContext = { upnToId: new Map(), groupNames: new Map(), ownersByGroup: new Map(), spDenials: 0, spProblem: null };

  constructor(private readonly o: GraphSourceOptions) {
    this.g = new GraphClient({ auth: o.auth, logger: o.logger, concurrency: o.concurrency, fetchImpl: o.fetchImpl });
  }

  describe() {
    return { authMode: this.o.auth.mode, identity: this.o.auth.identity, tenant: this.o.tenantName };
  }

  counters() {
    return this.g.counters();
  }

  async *principals(): AsyncIterable<SourcePrincipal> {
    const baseSelect = "id,displayName,userPrincipalName,mail,userType,accountEnabled";
    let pages: AsyncIterable<{ value: GraphUser[] }>;
    try {
      // signInActivity needs AuditLog.Read.All + Entra ID P1; fall back without it.
      const first = await this.g.get<{ value: GraphUser[]; "@odata.nextLink"?: string }>(`/users?$select=${baseSelect},signInActivity&$top=999`);
      pages = this.continue(first);
    } catch (e) {
      if (!(e instanceof GraphHttpError) || (e.status !== 403 && e.status !== 400)) throw e;
      this.o.logger.info("signInActivity unavailable; continuing without last sign-in");
      pages = this.g.pages<GraphUser>(`/users?$select=${baseSelect}&$top=999`);
    }
    for await (const page of pages) {
      for (const u of page.value) {
        const guest = u.userType === "Guest" || (u.userPrincipalName ?? "").includes("#EXT#");
        if (u.userPrincipalName) this.perm.upnToId.set(u.userPrincipalName.toLowerCase(), u.id);
        if (u.mail && !this.perm.upnToId.has(u.mail.toLowerCase())) this.perm.upnToId.set(u.mail.toLowerCase(), u.id);
        yield {
          ref: u.id,
          entraId: u.id,
          kind: guest ? "guest" : "user",
          upn: u.userPrincipalName,
          email: u.mail,
          displayName: u.displayName,
          isExternal: guest,
          accountEnabled: u.accountEnabled,
          lastSignIn: u.signInActivity?.lastSuccessfulSignInDateTime ?? u.signInActivity?.lastSignInDateTime,
          loginName: u.userPrincipalName ? `i:0#.f|membership|${u.userPrincipalName.toLowerCase()}` : undefined,
        };
      }
    }
    for await (const page of this.g.pages<GraphGroup>(`/groups?$select=id,displayName,mail,groupTypes,securityEnabled,resourceProvisioningOptions&$top=999`)) {
      for (const g of page.value) {
        const m365 = g.groupTypes?.includes("Unified");
        if (g.displayName) this.perm.groupNames.set(g.id, g.displayName);
        yield { ref: g.id, entraId: g.id, kind: m365 ? "group_m365" : "group_security", displayName: g.displayName, email: g.mail, isExternal: false };
      }
    }
  }

  private async *continue<T>(first: { value: T[]; "@odata.nextLink"?: string }): AsyncIterable<{ value: T[] }> {
    yield first;
    if (first["@odata.nextLink"]) yield* this.g.pages<T>(first["@odata.nextLink"]);
  }

  async *memberships(): AsyncIterable<SourceMembership> {
    const groups: GraphGroup[] = [];
    for await (const page of this.g.pages<GraphGroup>(`/groups?$select=id,groupTypes,resourceProvisioningOptions&$top=999`)) groups.push(...page.value);
    // Map M365 groups to their sites (team detection), 20 per $batch.
    const unified = groups.filter((g) => g.groupTypes?.includes("Unified"));
    for (let i = 0; i < unified.length; i += 20) {
      const chunk = unified.slice(i, i + 20);
      const res = await this.g.batch<{ id: string }>(chunk.map((g) => `/groups/${g.id}/sites/root?$select=id`));
      res.forEach((r, k) => {
        if (!(r instanceof Error)) this.groupSites.set(r.id, { groupId: chunk[k]!.id, isTeams: !!chunk[k]!.resourceProvisioningOptions?.includes("Team") });
      });
    }
    for (const g of groups) {
      for (const [rel, isOwner] of [["members", false], ["owners", true]] as const) {
        if (rel === "owners" && !g.groupTypes?.includes("Unified")) continue;
        try {
          for await (const page of this.g.pages<{ id: string }>(`/groups/${g.id}/${rel}?$select=id&$top=999`)) {
            for (const m of page.value) {
              if (isOwner) this.perm.ownersByGroup.set(g.id, [...(this.perm.ownersByGroup.get(g.id) ?? []), m.id]);
              yield { groupRef: g.id, memberRef: m.id, isOwner };
            }
          }
        } catch (e) {
          this.o.logger.warn("group membership read failed", { group: g.id, err: e });
        }
      }
    }
  }

  async *sites(scope: ScanScope): AsyncIterable<SourceSite> {
    const select = "id,webUrl,displayName,name,createdDateTime,lastModifiedDateTime,isPersonalSite";
    if (scope.kind === "sites") {
      for (const idOrUrl of scope.siteIds) {
        const path = idOrUrl.startsWith("http") ? siteUrlToPath(idOrUrl) : `/sites/${idOrUrl}`;
        yield* await this.withSubsites(this.toSite(await this.g.get<GraphSite>(`${path}?$select=${select}`)), select, new Set());
      }
      return;
    }
    const listPath =
      this.o.auth.mode === "app" ? `/sites/getAllSites?$select=${select}&$top=999` : `/sites?search=*&$select=${select}&$top=999`;
    const seen = new Set<string>();
    for await (const page of this.g.pages<GraphSite>(listPath)) {
      const wanted: SourceSite[] = [];
      for (const s of page.value) {
        const site = this.toSite(s);
        if (scope.kind === "onedrive" && site.kind !== "onedrive") continue;
        if (scope.kind === "sharepoint" && site.kind === "onedrive") continue;
        wanted.push(site);
      }
      for (const family of await Promise.all(wanted.map((site) => this.withSubsites(site, select, seen)))) yield* family;
    }
    if (this.o.auth.mode === "delegated" && scope.kind !== "sharepoint") {
      try {
        const me = await this.g.get<GraphDrive & { owner?: unknown }>(`/me/drive?$select=id,webUrl`);
        if (me.webUrl) yield { ref: `me:${me.id}`, url: me.webUrl.replace(/\/Documents$/, ""), title: "My OneDrive", kind: "onedrive" };
      } catch {
        /* no OneDrive */
      }
    }
  }

  /**
   * A site followed by everything below it. The tenant's site list only has top-level sites, while SharePoint's storage
   * figure covers the subsites too, so without this their content is counted but never listed.
   */
  private async withSubsites(site: SourceSite, select: string, seen: Set<string>): Promise<SourceSite[]> {
    if (seen.has(site.ref)) return [];
    seen.add(site.ref);
    const out = [site];
    if (site.kind === "onedrive") return out;
    const children: SourceSite[] = [];
    try {
      for await (const page of this.g.pages<GraphSite>(`/sites/${site.ref}/sites?$select=${select}`)) {
        for (const s of page.value) children.push({ ...this.toSite(s), kind: "subsite", title: `${site.title} › ${s.displayName ?? s.name ?? s.webUrl}` });
      }
    } catch (e) {
      if (e instanceof GraphHttpError && e.status === 404) return out;
      this.o.logger.warn("couldn't list subsites; keeping the ones from the last scan", { site: site.url, err: e });
      site.subsitesUnread = true;
    }
    for (const c of children) {
      const family = await this.withSubsites(c, select, seen);
      if (family.some((x) => x.subsitesUnread)) site.subsitesUnread = true;
      out.push(...family);
    }
    return out;
  }

  private toSite(s: GraphSite): SourceSite {
    const personal = s.isPersonalSite ?? /-my\.sharepoint\.com\/personal\//i.test(s.webUrl);
    const grp = this.groupSites.get(s.id);
    return {
      ref: s.id,
      url: s.webUrl,
      title: s.displayName ?? s.name ?? s.webUrl,
      kind: personal ? "onedrive" : grp ? "team" : /\/teams\//i.test(s.webUrl) ? "team" : "other",
      groupId: grp?.groupId,
      isTeams: grp?.isTeams,
      createdAt: s.createdDateTime,
      lastActivity: s.lastModifiedDateTime,
      status: "ok",
    };
  }

  async drives(site: SourceSite): Promise<SourceDrive[]> {
    const path = site.ref.startsWith("me:") ? `/me/drives` : `/sites/${site.ref}/drives`;
    const list: GraphDrive[] = [];
    try {
      const fields = "id,name,driveType,webUrl,quota,owner";
      const read = async (select: string) => {
        list.length = 0;
        for await (const page of this.g.pages<GraphDrive>(`${path}?$select=${select}`)) list.push(...page.value);
      };
      if (site.kind === "onedrive") await read(fields);
      else {
        // Graph leaves out built-in libraries (Site Assets, Site Pages, Style Library…) unless "system" is selected.
        try {
          await read(`${fields},system`);
        } catch (e) {
          if (!(e instanceof GraphHttpError) || e.status !== 400) throw e;
          await read(fields);
        }
      }
    } catch (e) {
      if (e instanceof GraphHttpError && (e.status === 403 || e.status === 401)) {
        site.status = "access_denied";
        return [];
      }
      // 423 resourceLocked: the site's lock state is NoAccess (typically a departed user's OneDrive
      // or a site an admin locked). Nobody can open it; record it rather than treating it as a failure.
      if (e instanceof GraphHttpError && e.status === 423) {
        site.status = "locked";
        site.lockState = "noaccess";
        return [];
      }
      throw e;
    }
    // Site storage = the library quota figure (site-collection level for SharePoint, user level for OneDrive).
    // A subsite's libraries report the whole site collection's figures, which belong to the top-level site.
    const collection = site.kind !== "subsite";
    const used = Math.max(0, ...list.map((d) => d.quota?.used ?? 0));
    if (used > 0 && collection) site.storageUsed = used;
    const total = Math.max(0, ...list.map((d) => d.quota?.total ?? 0));
    if (total > 0 && collection) site.storageQuota = total;
    if (site.kind === "onedrive") site.ownerRef = list.find((d) => d.owner?.user?.id)?.owner?.user?.id ?? site.ownerRef;
    return list
      .filter((d) => !/\/_catalogs\//i.test(d.webUrl ?? "")) // master pages, themes and other galleries
      .filter((d) => d.driveType === "documentLibrary" || d.driveType === "business" || d.driveType === "personal")
      .map((d) => ({ ref: d.id, siteRef: site.ref, name: d.name, driveType: d.driveType, webUrl: d.webUrl, quotaUsed: d.quota?.used }));
  }

  /** Site, library and unique-item permissions plus sharing links. */
  async permissions(site: SourceSite, drives: SourceDrive[], plan?: PermissionPlan) {
    return readSitePermissions(this.g, this.perm, site, drives, this.o.logger, plan);
  }

  async items(drive: SourceDrive, deltaLink?: string): Promise<ItemListing> {
    const headers = { Prefer: "deltashowremovedasdeleted, deltatraversepermissiongaps, deltashowsharingchanges, hierarchicalsharing" };
    const start = `/drives/${drive.ref}/root/delta?$select=${DELTA_SELECT}`;
    let reset = !deltaLink;
    let finalLink: string | undefined;
    let first: Record<string, unknown>;
    try {
      first = await this.g.get<Record<string, unknown>>(deltaLink ?? start, { headers });
    } catch (e) {
      if (e instanceof GraphHttpError && e.status === 410 && deltaLink) {
        this.o.logger.info("delta token expired; full resync", { drive: drive.ref });
        reset = true;
        first = await this.g.get<Record<string, unknown>>(start, { headers });
      } else throw e;
    }
    const g = this.g;
    async function* pages(): AsyncIterable<SourceItem[]> {
      let page: Record<string, unknown> | undefined = first;
      while (page) {
        yield ((page.value as GraphDriveItem[]) ?? []).map(toItem);
        const next = page["@odata.nextLink"] as string | undefined;
        finalLink = page["@odata.deltaLink"] as string | undefined;
        page = next ? await g.get<Record<string, unknown>>(next, { headers }) : undefined;
      }
    }
    return { reset, pages: pages(), deltaLink: () => finalLink };
  }
}

function toItem(i: GraphDriveItem): SourceItem {
  const user = (u?: { id?: string; displayName?: string; email?: string }) => (u?.id ? { ref: u.id, displayName: u.displayName, email: u.email } : undefined);
  return {
    ref: i.id,
    parentRef: i.root ? null : (i.parentReference?.id ?? null),
    isRoot: !!i.root,
    name: i.name ?? "",
    isFolder: !!i.folder || !!i.root,
    size: i.folder ? 0 : (i.size ?? 0),
    createdAt: i.createdDateTime,
    modifiedAt: i.lastModifiedDateTime,
    createdBy: user(i.createdBy?.user),
    modifiedBy: user(i.lastModifiedBy?.user),
    hash: i.file?.hashes?.quickXorHash,
    deleted: !!i.deleted,
    sharingChanged: String(i["@microsoft.graph.sharedChanged"] ?? "").toLowerCase() === "true",
  };
}

function siteUrlToPath(url: string): string {
  const u = new URL(url);
  return `/sites/${u.host}:${u.pathname.replace(/\/$/, "")}:`;
}
