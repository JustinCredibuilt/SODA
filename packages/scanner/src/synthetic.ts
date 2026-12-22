import type { ScanScope } from "@soda/core";
import type {
  ItemListing,
  SourceDrive,
  SourceGrant,
  SourceItem,
  SourceLink,
  SourceMembership,
  SourcePermissions,
  SourcePrincipal,
  SourceSecurable,
  SourceSite,
  TenantSource,
} from "./source.ts";

export interface SyntheticOptions {
  seed?: number;
  /** Approximate total items across all drives. */
  items?: number;
  users?: number;
  guests?: number;
  /** SharePoint sites (OneDrives are added per user on top). */
  sites?: number;
  /** 1 = baseline tenant. 2, 3, … apply deterministic changes (edits, deletes, new files) on top. */
  generation?: number;
  /** Reference "now" so data is stable across runs. */
  now?: Date;
  tenant?: string;
}

const DAY = 86_400_000;
const EXT: [string, number, number][] = [
  // ext, weight, median bytes
  ["docx", 18, 90_000],
  ["xlsx", 16, 120_000],
  ["pdf", 20, 450_000],
  ["pptx", 7, 2_500_000],
  ["jpg", 10, 1_800_000],
  ["png", 6, 400_000],
  ["msg", 6, 120_000],
  ["txt", 3, 6_000],
  ["csv", 3, 300_000],
  ["zip", 3, 25_000_000],
  ["mp4", 2, 180_000_000],
  ["mov", 1, 350_000_000],
  ["dwg", 2, 3_000_000],
  ["pst", 0.3, 2_000_000_000],
  ["iso", 0.2, 3_500_000_000],
];
const EXT_TOTAL = EXT.reduce((a, e) => a + e[1], 0);
const WORDS = [
  "Budget", "Report", "Invoice", "Quote", "Plan", "Minutes", "Service", "Parts", "Warranty", "Dealer",
  "Policy", "Draft", "Final", "Review", "Spec", "Manual", "Campaign", "Photo", "Contract", "Schedule",
];
const FOLDERS = ["2021", "2022", "2023", "2024", "2025", "2026", "Archive", "Projects", "Admin", "Customers", "Shared", "Templates", "Old", "Q1", "Q2", "Q3", "Q4"];
const FIRST = ["Alex", "Jordan", "Sam", "Taylor", "Morgan", "Casey", "Riley", "Jamie", "Avery", "Quinn", "Drew", "Robin", "Kai", "Noah", "Maya", "Liam", "Emma", "Ava"];
const LAST = ["Nguyen", "Smith", "Patel", "Brown", "Lee", "Martin", "Wilson", "Tremblay", "Roy", "Gagnon", "Ortiz", "Khan", "Whitfield", "Chen"];

/** Small, fast deterministic PRNG. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

interface GenItem extends SourceItem {
  depth: number;
}

/**
 * Realistic fake tenant: users/guests/groups, team & communication sites, OneDrives,
 * folder trees with skewed sizes and ages, unique permissions and sharing links.
 * Deterministic for a given seed + generation; generation N+1 is a delta on top of N.
 */
export class SyntheticTenantSource implements TenantSource {
  private readonly o: Required<SyntheticOptions>;
  private readonly users: SourcePrincipal[] = [];
  private readonly groups: SourcePrincipal[] = [];
  private readonly siteList: SourceSite[] = [];
  private readonly drivesBySite = new Map<string, SourceDrive[]>();
  private readonly itemsPerDrive = new Map<string, number>();
  private readonly members: SourceMembership[] = [];
  private calls = 0;

  constructor(opts: SyntheticOptions = {}) {
    this.o = {
      seed: opts.seed ?? 42,
      items: opts.items ?? 50_000,
      users: opts.users ?? 60,
      guests: opts.guests ?? 8,
      sites: opts.sites ?? 25,
      generation: opts.generation ?? 1,
      now: opts.now ?? new Date("2026-12-14T09:00:00Z"),
      tenant: opts.tenant ?? "contoso",
    };
    this.build();
  }

  describe() {
    return { authMode: "synthetic" as const, identity: `synthetic(seed=${this.o.seed},gen=${this.o.generation})`, tenant: this.o.tenant };
  }

  counters() {
    return { apiCalls: this.calls, throttledSeconds: 0 };
  }

  private get now() {
    return this.o.now.getTime() + (this.o.generation - 1) * DAY;
  }

  private build() {
    const r = mulberry32(this.o.seed);
    const domain = `${this.o.tenant}.com`;
    for (let i = 0; i < this.o.users; i++) {
      const name = `${FIRST[i % FIRST.length]} ${LAST[Math.floor(i / FIRST.length) % LAST.length]}${i >= FIRST.length * LAST.length ? i : ""}`;
      const upn = `${name.toLowerCase().replace(/[^a-z0-9]+/g, ".")}@${domain}`;
      const enabled = r() > 0.08;
      this.users.push({
        ref: `u-${i.toString().padStart(4, "0")}`,
        entraId: `u-${i.toString().padStart(4, "0")}`,
        kind: "user",
        upn,
        email: upn,
        displayName: name,
        isExternal: false,
        accountEnabled: enabled,
        lastSignIn: new Date(this.now - Math.floor(r() * (enabled ? 30 : 400)) * DAY).toISOString(),
        loginName: `i:0#.f|membership|${upn}`,
      });
    }
    for (let i = 0; i < this.o.guests; i++) {
      const mail = `partner${i}@vendor${i % 3}.example`;
      this.users.push({
        ref: `g-${i.toString().padStart(4, "0")}`,
        entraId: `g-${i.toString().padStart(4, "0")}`,
        kind: "guest",
        upn: `${mail.replace("@", "_")}#EXT#@${domain}`,
        email: mail,
        displayName: `Partner ${i} (Vendor ${i % 3})`,
        isExternal: true,
        accountEnabled: true,
        lastSignIn: new Date(this.now - Math.floor(r() * 200) * DAY).toISOString(),
      });
    }
    this.groups.push(
      { ref: "claim:everyone", kind: "claim", loginName: "c:0(.s|true", displayName: "Everyone", isExternal: false },
      { ref: "claim:eeeu", kind: "claim", loginName: `c:0-.f|rolemanager|spo-grid-all-users/${this.o.tenant}`, displayName: "Everyone except external users", isExternal: false },
      { ref: "sg-it", entraId: "sg-it", kind: "group_security", displayName: "IT Department", isExternal: false },
      { ref: "sg-finance", entraId: "sg-finance", kind: "group_security", displayName: "Finance Team", isExternal: false },
    );
    const internal = this.users.filter((u) => u.kind === "user");
    for (const u of internal.slice(0, 6)) this.members.push({ groupRef: "sg-it", memberRef: u.ref, isOwner: false });
    for (const u of internal.slice(6, 14)) this.members.push({ groupRef: "sg-finance", memberRef: u.ref, isOwner: false });

    // SharePoint sites
    const kinds: SourceSite["kind"][] = ["team", "team", "team", "communication", "team", "classic", "channel", "communication"];
    const siteNames = ["Marketing Assets", "Dealer Portal", "Engineering", "Service Manuals", "Parts Catalogue", "Finance", "Sales", "HR Shared", "Fleet Ops", "Warranty Claims", "Legal", "IT Projects", "Training", "Quality", "Procurement", "Exec Team", "Customer Care", "Rentals", "Safety", "Product Mgmt", "Facilities", "Archive 2019", "Board", "Events", "Intranet Home"];
    for (let s = 0; s < this.o.sites; s++) {
      const title = siteNames[s % siteNames.length]! + (s >= siteNames.length ? ` ${Math.floor(s / siteNames.length) + 1}` : "");
      const kind = kinds[s % kinds.length]!;
      const slug = title.replace(/[^A-Za-z0-9]/g, "");
      const ref = `${this.o.tenant}.sharepoint.com,site-${s},web-${s}`;
      const groupRef = kind === "team" || kind === "channel" ? `m365-${s}` : undefined;
      if (groupRef) {
        this.groups.push({ ref: groupRef, entraId: groupRef, kind: "group_m365", displayName: title, isExternal: false, email: `${slug.toLowerCase()}@${this.o.tenant}.com` });
        const ownerCount = s % 9 === 4 ? 0 : 1 + Math.floor(r() * 3);
        const memberCount = 3 + Math.floor(r() * 15);
        for (let k = 0; k < memberCount; k++) {
          const u = internal[Math.floor(r() * internal.length)]!;
          this.members.push({ groupRef, memberRef: u.ref, isOwner: k < ownerCount });
        }
        if (s % 5 === 1) this.members.push({ groupRef, memberRef: this.users[this.users.length - 1 - (s % this.o.guests)]!.ref, isOwner: false });
      }
      this.siteList.push({
        ref,
        url: `https://${this.o.tenant}.sharepoint.com/sites/${slug}${s >= siteNames.length ? s : ""}`,
        title,
        kind,
        template: kind === "communication" ? "SITEPAGEPUBLISHING#0" : kind === "classic" ? "STS#0" : "GROUP#0",
        groupId: groupRef,
        isTeams: kind === "team" || kind === "channel",
        sensitivity: s % 4 === 0 ? "Confidential" : s % 4 === 1 ? "General" : undefined,
        sharingCap: ["ExternalUserAndGuestSharing", "ExistingExternalUserSharingOnly", "ExternalUserSharingOnly", "Disabled"][s % 4],
        createdAt: new Date(this.now - (400 + Math.floor(r() * 2500)) * DAY).toISOString(),
        lastActivity: new Date(this.now - Math.floor(r() * (s % 7 === 6 ? 900 : 60)) * DAY).toISOString(),
        storageQuota: 27_487_790_694_400,
        status: "ok",
      });
    }
    // OneDrives
    for (const u of internal) {
      this.siteList.push({
        ref: `${this.o.tenant}-my.sharepoint.com,od-${u.ref},web`,
        url: `https://${this.o.tenant}-my.sharepoint.com/personal/${u.upn!.replace(/[@.]/g, "_")}`,
        title: u.displayName!,
        kind: "onedrive",
        template: "SPSPERS#10",
        ownerRef: u.ref,
        createdAt: new Date(this.now - (200 + Math.floor(r() * 1500)) * DAY).toISOString(),
        lastActivity: new Date(this.now - Math.floor(r() * 120) * DAY).toISOString(),
        storageQuota: 1_099_511_627_776,
        status: "ok",
      });
    }
    // Drives + item budget (skewed: a few sites hold most content)
    const weights: number[] = [];
    for (const site of this.siteList) {
      const n = site.kind === "onedrive" ? 1 : 1 + Math.floor(r() * 3);
      const libNames = ["Documents", "Site Assets", "Archive", "Media"];
      const drives: SourceDrive[] = [];
      for (let d = 0; d < n; d++) {
        const ref = `b!${hash(site.ref + d).toString(36)}${d}`;
        drives.push({ ref, siteRef: site.ref, name: site.kind === "onedrive" ? "OneDrive" : libNames[d]!, driveType: site.kind === "onedrive" ? "business" : "documentLibrary", webUrl: `${site.url}/${site.kind === "onedrive" ? "Documents" : libNames[d]!.replace(" ", "%20")}` });
        weights.push(site.kind === "onedrive" ? 0.3 + r() : Math.pow(r(), 3) * 20 + 0.2);
      }
      this.drivesBySite.set(site.ref, drives);
    }
    const allDrives = [...this.drivesBySite.values()].flat();
    const wsum = weights.reduce((a, b) => a + b, 0);
    allDrives.forEach((d, i) => this.itemsPerDrive.set(d.ref, Math.max(3, Math.round((weights[i]! / wsum) * this.o.items))));
  }

  async *principals(): AsyncIterable<SourcePrincipal> {
    this.calls++;
    for (const p of [...this.users, ...this.groups.filter((g) => g.kind !== "claim")]) yield p;
  }

  async *memberships(): AsyncIterable<SourceMembership> {
    this.calls++;
    for (const m of this.members) yield m;
  }

  async *sites(scope: ScanScope): AsyncIterable<SourceSite> {
    this.calls++;
    for (const s of this.siteList) {
      if (scope.kind === "onedrive" && s.kind !== "onedrive") continue;
      if (scope.kind === "sharepoint" && s.kind === "onedrive") continue;
      if (scope.kind === "sites" && !scope.siteIds.includes(s.ref) && !scope.siteIds.includes(s.url)) continue;
      yield s;
    }
  }

  async drives(site: SourceSite): Promise<SourceDrive[]> {
    this.calls++;
    return this.drivesBySite.get(site.ref) ?? [];
  }

  /** Generation-1 tree for a drive (deterministic). */
  private baseTree(drive: SourceDrive): GenItem[] {
    const n = this.itemsPerDrive.get(drive.ref) ?? 10;
    const r = mulberry32(hash(drive.ref) ^ this.o.seed);
    const users = this.users;
    const items: GenItem[] = [{ ref: `${drive.ref}:root`, parentRef: null, isRoot: true, name: "root", isFolder: true, size: 0, depth: 0 }];
    const folders: GenItem[] = [items[0]!];
    for (let i = 1; i < n; i++) {
      // bias parent choice toward recent folders → deeper, more realistic trees
      const parent = folders[Math.max(0, folders.length - 1 - Math.floor(Math.pow(r(), 2) * folders.length))]!;
      const isFolder = r() < 0.09 && parent.depth < 8;
      const created = this.now - Math.floor(30 + r() * 8 * 365) * DAY;
      const modified = Math.min(this.now - DAY, created + Math.floor(Math.pow(r(), 2.5) * (this.now - created)));
      const by = users[Math.floor(r() * users.length)]!;
      let item: GenItem;
      if (isFolder) {
        item = { ref: `${drive.ref}:i${i}`, parentRef: parent.ref, name: `${FOLDERS[Math.floor(r() * FOLDERS.length)]} ${i}`, isFolder: true, size: 0, depth: parent.depth + 1, createdAt: new Date(created).toISOString(), modifiedAt: new Date(modified).toISOString(), createdBy: { ref: by.ref, displayName: by.displayName }, modifiedBy: { ref: by.ref, displayName: by.displayName } };
        folders.push(item);
      } else {
        let pick = r() * EXT_TOTAL;
        let ext = EXT[0]!;
        for (const e of EXT) {
          pick -= e[1];
          if (pick <= 0) {
            ext = e;
            break;
          }
        }
        const size = Math.max(1, Math.round(ext[2] * Math.exp((r() - 0.5) * 2.4)));
        const word = WORDS[Math.floor(r() * WORDS.length)]!;
        const dup = r() < 0.03; // some duplicate content
        item = {
          ref: `${drive.ref}:i${i}`,
          parentRef: parent.ref,
          name: `${word} ${dup ? "copy" : i}.${ext[0]}`,
          isFolder: false,
          size: dup ? ext[2] : size,
          depth: parent.depth + 1,
          createdAt: new Date(created).toISOString(),
          modifiedAt: new Date(modified).toISOString(),
          createdBy: { ref: by.ref, displayName: by.displayName, email: by.email },
          modifiedBy: { ref: by.ref, displayName: by.displayName, email: by.email },
          hash: dup ? `dup-${ext[0]}` : `h-${hash(drive.ref + i).toString(36)}`,
        };
      }
      items.push(item);
    }
    return items;
  }

  /** Changes generation g applies on top of g-1. */
  private changes(drive: SourceDrive, base: GenItem[], g: number): { modified: GenItem[]; deleted: GenItem[]; added: GenItem[] } {
    const r = mulberry32(hash(`${drive.ref}|gen${g}`) ^ this.o.seed);
    const when = new Date(this.o.now.getTime() + (g - 1) * DAY - 3600_000).toISOString();
    const modified: GenItem[] = [];
    const deleted: GenItem[] = [];
    for (const it of base) {
      if (it.isFolder) continue;
      const x = r();
      if (x < 0.01) deleted.push({ ...it, deleted: true });
      else if (x < 0.03) modified.push({ ...it, size: Math.round(it.size * (0.8 + r() * 0.6)), modifiedAt: when });
    }
    const folders = base.filter((i) => i.isFolder);
    const added: GenItem[] = [];
    const nAdd = Math.max(1, Math.round(base.length * 0.01));
    for (let k = 0; k < nAdd; k++) {
      const parent = folders[Math.floor(r() * folders.length)]!;
      added.push({ ref: `${drive.ref}:g${g}n${k}`, parentRef: parent.ref, name: `New ${WORDS[k % WORDS.length]} ${g}-${k}.docx`, isFolder: false, size: 50_000 + Math.floor(r() * 500_000), depth: parent.depth + 1, createdAt: when, modifiedAt: when, createdBy: { ref: this.users[k % this.users.length]!.ref } });
    }
    return { modified, deleted, added };
  }

  /** Full state of a drive at generation g. */
  private stateAt(drive: SourceDrive, g: number): GenItem[] {
    let items = this.baseTree(drive);
    for (let gen = 2; gen <= g; gen++) {
      const c = this.changes(drive, items, gen);
      const del = new Set(c.deleted.map((d) => d.ref));
      const mod = new Map(c.modified.map((m) => [m.ref, m]));
      items = items.filter((i) => !del.has(i.ref)).map((i) => mod.get(i.ref) ?? i);
      items.push(...c.added);
    }
    return items;
  }

  async items(drive: SourceDrive, deltaLink?: string): Promise<ItemListing> {
    const g = this.o.generation;
    const m = deltaLink?.match(/^synthetic:gen:(\d+)$/);
    const fromGen = m ? Number(m[1]) : 0;
    let rows: GenItem[];
    let reset = true;
    if (fromGen > 0 && fromGen <= g) {
      reset = false;
      rows = [];
      let state = this.stateAt(drive, fromGen);
      for (let gen = fromGen + 1; gen <= g; gen++) {
        const c = this.changes(drive, state, gen);
        rows.push(...c.modified, ...c.deleted, ...c.added);
        const del = new Set(c.deleted.map((d) => d.ref));
        const mod = new Map(c.modified.map((x) => [x.ref, x]));
        state = state.filter((i) => !del.has(i.ref)).map((i) => mod.get(i.ref) ?? i);
        state.push(...c.added);
      }
    } else {
      rows = this.stateAt(drive, g);
    }
    const countCall = () => this.calls++;
    return {
      reset,
      deltaLink: () => `synthetic:gen:${g}`,
      pages: (async function* () {
        for (let i = 0; i < rows.length; i += 1000) {
          countCall();
          yield rows.slice(i, i + 1000).map(({ depth: _d, ...rest }) => rest as SourceItem);
        }
      })(),
    };
  }

  async permissions(site: SourceSite, drives: SourceDrive[]): Promise<SourcePermissions> {
    this.calls++;
    const r = mulberry32(hash(`perm|${site.ref}`) ^ this.o.seed);
    const principals: SourcePrincipal[] = this.groups.filter((g) => g.kind === "claim");
    const memberships: SourceMembership[] = [];
    const securables: SourceSecurable[] = [{ ref: site.ref, kind: "site", url: site.url }];
    const grants: SourceGrant[] = [];
    const links: SourceLink[] = [];
    const internal = this.users.filter((u) => u.kind === "user");
    const guests = this.users.filter((u) => u.kind === "guest");

    if (site.kind === "onedrive") {
      grants.push({ securableRef: site.ref, principalRef: site.ownerRef!, role: "Full Control" });
    } else {
      const owners = `spg:${site.ref}:owners`;
      const visitors = `spg:${site.ref}:visitors`;
      principals.push(
        { ref: owners, kind: "sp_group", loginName: `${site.title} Owners`, displayName: `${site.title} Owners`, isExternal: false, siteRef: site.ref },
        { ref: visitors, kind: "sp_group", loginName: `${site.title} Visitors`, displayName: `${site.title} Visitors`, isExternal: false, siteRef: site.ref },
      );
      if (site.groupId) {
        grants.push({ securableRef: site.ref, principalRef: site.groupId, role: "Edit" });
        for (const m of this.members.filter((x) => x.groupRef === site.groupId && x.isOwner)) memberships.push({ groupRef: owners, memberRef: m.memberRef, isOwner: false });
      } else {
        const n = 1 + Math.floor(r() * 2);
        for (let i = 0; i < n; i++) memberships.push({ groupRef: owners, memberRef: internal[Math.floor(r() * internal.length)]!.ref, isOwner: false });
        grants.push({ securableRef: site.ref, principalRef: r() < 0.5 ? "sg-finance" : "sg-it", role: "Edit" });
      }
      grants.push({ securableRef: site.ref, principalRef: owners, role: "Full Control" }, { securableRef: site.ref, principalRef: visitors, role: "Read" });
      memberships.push({ groupRef: visitors, memberRef: internal[Math.floor(r() * internal.length)]!.ref, isOwner: false });
      if (site.kind === "communication") grants.push({ securableRef: site.ref, principalRef: "claim:eeeu", role: "Read" });
    }

    for (const drive of drives) {
      const items = this.stateAt(drive, this.o.generation);
      if (site.kind !== "onedrive" && r() < 0.15) {
        const lref = `list:${drive.ref}`;
        securables.push({ ref: lref, kind: "list", driveRef: drive.ref, url: drive.webUrl });
        grants.push({ securableRef: lref, principalRef: "claim:eeeu", role: "Read" });
      }
      for (const it of items) {
        if (it.isRoot) continue;
        const x = r();
        const sref = `item:${drive.ref}:${it.ref}`;
        if (x < 0.004) {
          securables.push({ ref: sref, kind: "item", driveRef: drive.ref, itemRef: it.ref });
          const who = r() < 0.3 && guests.length ? guests[Math.floor(r() * guests.length)]! : internal[Math.floor(r() * internal.length)]!;
          grants.push({ securableRef: sref, principalRef: who.ref, role: r() < 0.5 ? "Edit" : "Read" });
        } else if (x < 0.012) {
          securables.push({ ref: sref, kind: "item", driveRef: drive.ref, itemRef: it.ref });
          const scope = r() < (site.kind === "onedrive" ? 0.35 : 0.2) ? "anonymous" : r() < 0.6 ? "organization" : "users";
          links.push({
            securableRef: sref,
            scope,
            type: r() < 0.7 ? "view" : "edit",
            createdByRef: it.createdBy?.ref,
            createdAt: it.modifiedAt,
            expiresAt: r() < 0.3 ? new Date(this.now + Math.floor(r() * 90) * DAY).toISOString() : undefined,
            hasPassword: scope === "anonymous" && r() < 0.15,
            recipientCount: scope === "users" ? 1 + Math.floor(r() * 4) : undefined,
          });
        }
      }
    }
    return { principals, memberships, securables, grants, links };
  }
}
