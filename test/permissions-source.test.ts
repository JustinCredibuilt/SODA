import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { silentLogger, snapshotManifestSchema, type ScannerAuth } from "@soda/core";
import { DuckDbQueryStore, FsBlobStore, SqliteMetaStore } from "@soda/adapters";
import { GraphTenantSource, runScan } from "@soda/scanner";

const auth: ScannerAuth = { mode: "app", identity: "test", getToken: async () => "tok" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const ANN = "11111111-0000-0000-0000-000000000001";
const BOB = "11111111-0000-0000-0000-000000000002";
const GUEST = "11111111-0000-0000-0000-000000000003";
const TEAM = "22222222-0000-0000-0000-000000000001"; // M365 group behind the site
const IT = "22222222-0000-0000-0000-000000000002"; // security group
const L1 = "33333333-0000-0000-0000-000000000001"; // Documents library
const L2 = "33333333-0000-0000-0000-000000000002"; // Style Library (not a scanned drive)
const SP = "https://contoso.sharepoint.com/sites/TeamA";
const ROOT = "/sites/TeamA/Shared Documents";

const principal = (Id: number, LoginName: string, Title: string, PrincipalType: number, Email?: string) => ({ Id, LoginName, Title, PrincipalType, Email });
const ra = (m: ReturnType<typeof principal>, ...roles: string[]) => ({ PrincipalId: m.Id, Member: m, RoleDefinitionBindings: roles.map((Name) => ({ Name, Hidden: false })) });
const OWNERS = principal(3, "Team A Owners", "Team A Owners", 8);

/** Fake Graph + SharePoint REST for one team site with unique permissions on a library and two items. */
function fakeTenant(opts: { denySecret?: boolean } = {}) {
  const calls: string[] = [];
  let batchRound = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    const u = new URL(url);
    const accept = new Headers(init?.headers).get("accept") ?? "";
    if (u.host === "graph.microsoft.com" && /odata=/.test(accept)) return json({ error: { code: "BadRequest" } }, 400);
    if (u.host.endsWith("sharepoint.com") && !/odata=nometadata/.test(accept)) return json({ error: "SharePoint wants nometadata in this test" }, 400);
    const p = decodeURIComponent(u.pathname).replace("/v1.0", "");

    // ---- Graph: directory ----
    if (p === "/users")
      return json({ value: [
        { id: ANN, displayName: "Ann", userPrincipalName: "ann@contoso.com", accountEnabled: true },
        { id: BOB, displayName: "Bob", userPrincipalName: "bob@contoso.com", accountEnabled: true },
        { id: GUEST, displayName: "Xavier (guest)", userPrincipalName: "x_y.com#EXT#@contoso.com", mail: "x@y.com", userType: "Guest" },
      ] });
    if (p === "/groups" && u.searchParams.get("$select")?.includes("displayName"))
      return json({ value: [{ id: TEAM, displayName: "Team A", groupTypes: ["Unified"] }, { id: IT, displayName: "IT Staff", groupTypes: [], securityEnabled: true }] });
    if (p === "/groups") return json({ value: [{ id: TEAM, groupTypes: ["Unified"] }, { id: IT, groupTypes: [] }] });
    if (p === `/groups/${TEAM}/members`) return json({ value: [{ id: ANN }, { id: BOB }] });
    if (p === `/groups/${TEAM}/owners`) return json({ value: [{ id: ANN }] });
    if (p === `/groups/${IT}/members`) return json({ value: [{ id: BOB }] });

    // ---- Graph: sites, drives, content ----
    if (p === "/sites/getAllSites") return json({ value: [{ id: "site1", webUrl: SP, displayName: "Team A" }, { id: "site2", webUrl: "https://contoso.sharepoint.com/sites/Secret", displayName: "Secret" }] });
    if (p === "/sites/site1/drives") return json({ value: [{ id: "d1", name: "Documents", driveType: "documentLibrary", webUrl: `${SP}/Shared%20Documents`, quota: { used: 9000, total: 1e12 } }] });
    if (p === "/sites/site2/drives") return json({ value: [] });
    if (p === "/sites/site1/lists") return json({ value: [{ id: L1, drive: { id: "d1" } }, { id: L2 }] });
    if (p === "/drives/d1/root/delta" && u.searchParams.get("token") === "t1")
      return json({ value: [
        // Budget.xlsx was just shared with Ann (Graph flags it); Plan #1.docx, unique last time, was edited.
        { id: "a", name: "Budget.xlsx", size: 1500, file: {}, parentReference: { id: "f1" }, "@microsoft.graph.sharedChanged": "True" },
        { id: "b", name: "Plan #1.docx", size: 2500, file: {}, parentReference: { id: "root" } },
        { id: "c", name: "Notes.txt", size: 10, file: {}, parentReference: { id: "root" } },
      ], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/d1/root/delta?token=t2" });
    if (p === "/drives/d1/root/delta")
      return json({ value: [
        { id: "root", name: "root", root: {}, folder: {} },
        { id: "f1", name: "Projects", folder: {}, parentReference: { id: "root" } },
        { id: "a", name: "Budget.xlsx", size: 1000, file: {}, parentReference: { id: "f1" } },
        { id: "b", name: "Plan #1.docx", size: 2000, file: {}, parentReference: { id: "root" } },
      ], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/d1/root/delta?token=t1" });
    if (p === "/$batch" && method === "POST") {
      const reqs = (JSON.parse(String(init?.body)) as { requests: { id: string; url: string }[] }).requests;
      if (reqs[0]!.url.includes("/sites/root")) return json({ responses: [] });
      batchRound++;
      return json({ responses: reqs.map((r) => {
        const path = decodeURIComponent(r.url);
        const ids: Record<string, string> = { a: "2", b: "3" };
        const byId = /^\/drives\/d1\/items\/(\w+)\?\$select=id,sharepointIds$/.exec(path);
        if (byId) return { id: r.id, status: 200, body: { id: byId[1], sharepointIds: { listItemId: ids[byId[1]!] } } };
        if (path === "/drives/d1/root:/Projects/Budget.xlsx:/permissions")
          return { id: r.id, status: 200, body: { value: [{ id: "p6", roles: ["read"], grantedToV2: { user: { id: ANN, displayName: "Ann" } } }] } };
        if (path === "/drives/d1/root:/Projects:/permissions")
          return { id: r.id, status: 200, body: { value: [
            { id: "p1", roles: ["write"], grantedToV2: { user: { id: BOB, displayName: "Bob" } } },
            { id: "p2", roles: ["read"], link: { scope: "organization", type: "view" } },
            { id: "p3", roles: ["owner"], grantedToV2: { siteGroup: { id: "3", displayName: "Team A Owners" } }, inheritedFrom: {} },
          ] } };
        if (path === "/drives/d1/root:/Plan #1.docx:/permissions") {
          // Throttled on the first round, like Graph does inside batches.
          if (batchRound === 1) return { id: r.id, status: 429, headers: { "Retry-After": "0" }, body: { error: { code: "TooManyRequests" } } };
          return { id: r.id, status: 200, body: { value: [
            { id: "p4", roles: ["write"], link: { scope: "anonymous", type: "edit" }, expirationDateTime: "2027-01-01T00:00:00Z", hasPassword: true },
            { id: "p5", roles: ["write"], link: { scope: "users", type: "edit" }, grantedToIdentitiesV2: [{ user: { id: GUEST } }, { siteUser: { loginName: "i:0#.f|membership|x_y.com#ext#@contoso.com" } }] },
          ] } };
        }
        return { id: r.id, status: 404, body: { error: { code: "itemNotFound" } } };
      }) });
    }

    // ---- SharePoint REST ----
    if (u.host === "contoso.sharepoint.com") {
      if (p === "/sites/Secret/_api/web/roleassignments" && opts.denySecret) return json({ "odata.error": { message: { value: "Access denied." } } }, 403);
      if (p === "/sites/Secret/_api/web/roleassignments") return json({ value: [] });
      if (p.startsWith("/sites/Secret/_api/web/")) return json({ value: [] });
      if (p === "/sites/TeamA/_api/web/roleassignments")
        return json({ value: [
          ra(OWNERS, "Full Control"),
          ra(principal(5, `c:0o.c|federateddirectoryclaimprovider|${TEAM}`, "Team A Members", 4), "Edit", "Limited Access"),
          ra(principal(6, "c:0-.f|rolemanager|spo-grid-all-users/tenant-id", "Everyone except external users", 4), "Read"),
          ra(principal(7, "i:0#.f|membership|old@contoso.com", "Old Employee", 1, "old@contoso.com"), "Read"),
          ra(principal(9, "Limited Access System Group For Web x", "Limited Access System Group For Web x", 8), "Limited Access"),
          ra(principal(1073741823, "SHAREPOINT\\system", "System Account", 1), "Full Control"),
        ] });
      if (p === "/sites/TeamA/_api/web/sitegroups")
        return json({ value: [
          { ...OWNERS, Users: [principal(11, `c:0o.c|federateddirectoryclaimprovider|${TEAM}_o`, "Team A Owners", 4)] },
          { ...principal(4, "Team A Visitors", "Team A Visitors", 8), Users: [principal(12, "i:0#.f|membership|bob@contoso.com", "Bob", 1)] },
          { ...principal(10, "SharingLinks.abc.OrganizationView.def", "SharingLinks.abc.OrganizationView.def", 8), Users: [principal(12, "i:0#.f|membership|bob@contoso.com", "Bob", 1)] },
        ] });
      if (p === "/sites/TeamA/_api/web/lists")
        return json({ value: [
          { Id: L1, Title: "Documents", HasUniqueRoleAssignments: true, Hidden: false, BaseTemplate: 101, RootFolder: { ServerRelativeUrl: ROOT } },
          { Id: L2, Title: "Style Library", HasUniqueRoleAssignments: true, Hidden: false, BaseTemplate: 101, RootFolder: { ServerRelativeUrl: "/sites/TeamA/Style Library" } },
        ] });
      if (p === `/sites/TeamA/_api/web/lists(guid'${L1}')/roleassignments`)
        return json({ value: [ra(OWNERS, "Full Control"), ra(principal(13, `c:0t.c|tenant|${IT}`, "IT Staff", 4), "Contribute")] });
      if (p === `/sites/TeamA/_api/web/lists(guid'${L1}')/items` && u.searchParams.get("$filter")) {
        const all = [
          { Id: 1, FileRef: `${ROOT}/Projects`, HasUniqueRoleAssignments: true },
          { Id: 2, FileRef: `${ROOT}/Projects/Budget.xlsx`, HasUniqueRoleAssignments: true },
          { Id: 3, FileRef: `${ROOT}/Plan #1.docx`, HasUniqueRoleAssignments: true },
        ];
        const want = [...u.searchParams.get("$filter")!.matchAll(/Id eq (\d+)/g)].map((m) => Number(m[1]));
        return json({ value: all.filter((x) => want.includes(x.Id)) });
      }
      if (p === `/sites/TeamA/_api/web/lists(guid'${L1}')/items`) {
        if (u.searchParams.get("p") === "2") return json({ value: [{ Id: 3, FileRef: `${ROOT}/Plan #1.docx`, HasUniqueRoleAssignments: true }] });
        return json({ value: [
          { Id: 1, FileRef: `${ROOT}/Projects`, HasUniqueRoleAssignments: true },
          { Id: 2, FileRef: `${ROOT}/Projects/Budget.xlsx`, HasUniqueRoleAssignments: false },
        ], "odata.nextLink": `${SP}/_api/web/lists(guid'${L1}')/items?$select=Id&$top=5000&p=2` });
      }
    }
    return json({ error: { code: "notFound", url } }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function scan(opts: { denySecret?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "soda-perm-graph-"));
  const blobs = new FsBlobStore(join(root, "lake"));
  const t = fakeTenant(opts);
  const scanId = "20261217T090000Z-perm01";
  const s = await runScan({
    scanId,
    meta: new SqliteMetaStore(join(root, "meta.db")),
    blobs,
    workDir: join(root, "work"),
    logger: silentLogger,
    depth: ["structure", "content", "permissions"],
    mode: "full",
    scope: { kind: "all" },
    trigger: "test",
    requestedBy: "t",
    source: new GraphTenantSource({ auth, logger: silentLogger, tenantName: "contoso", fetchImpl: t.fetchImpl }),
  });
  const manifest = snapshotManifestSchema.parse(JSON.parse((await blobs.getText(`scans/${scanId}/manifest.json`))!));
  const q = new DuckDbQueryStore();
  await q.open(join(root, "lake", "scans", scanId), manifest);
  return { s, q, calls: t.calls };
}

describe("real permissions (SharePoint REST + Graph item permissions)", () => {
  it("reads site, library and unique-item permissions and maps them to directory principals", async () => {
    const { s, q, calls } = await scan();
    expect(s.error).toBeUndefined();
    expect(s.stats).toMatchObject({ errors: 0, links: 3 });
    expect(calls.every((c) => c.startsWith("GET") || c.startsWith("POST https://graph.microsoft.com/v1.0/$batch"))).toBe(true);

    const grants = async (where: string) =>
      (await q.all<{ who: string; role: string }>(`SELECT p.display_name who, g.role FROM perm_grant g JOIN securable s USING (securable_key) JOIN principal p USING (principal_key) WHERE ${where} ORDER BY 1, 2`)).map((r) => `${r.who}: ${r.role}`);

    // Site: SharePoint group, M365 group members, "Everyone except external users", a deleted user. No Limited Access, no system account.
    expect(await grants("s.kind = 'site' AND s.url LIKE '%TeamA'")).toEqual(["Everyone except external users: Read", "Old Employee: Read", "Team A: Edit", "Team A Owners: Full Control"]);
    // Library with unique permissions; the Style Library isn't a scanned drive, so it's ignored.
    expect(await grants("s.kind = 'list'")).toEqual(["IT Staff: Contribute", "Team A Owners: Full Control"]);
    // Items: direct grant on the folder (inherited entries skipped), and the people named on a "specific people" link (guest de-duplicated).
    expect(await grants("s.kind = 'item' AND s.url LIKE '%/Projects'")).toEqual(["Bob: Edit"]);
    expect(await grants("s.kind = 'item' AND s.url LIKE '%Plan #1.docx'")).toEqual(["Xavier (guest): Edit"]);

    // Links: organization view on the folder; anyone-edit (expiring, password) and specific-people on the file.
    const links = await q.all<{ scope: string; link_type: string; has_password: boolean; expires: string | null; recipient_count: number | null; name: string }>(
      `SELECT l.scope, l.link_type, l.has_password, strftime(l.expires_at, '%Y-%m-%d') expires, l.recipient_count, i.name
       FROM sharing_link l JOIN securable s USING (securable_key) JOIN item i USING (item_key) ORDER BY l.scope`);
    expect(links).toEqual([
      { scope: "anonymous", link_type: "edit", has_password: true, expires: "2027-01-01", recipient_count: null, name: "Plan #1.docx" },
      { scope: "organization", link_type: "view", has_password: null, expires: null, recipient_count: null, name: "Projects" },
      { scope: "users", link_type: "edit", has_password: null, expires: null, recipient_count: 2, name: "Plan #1.docx" },
    ]);
    const items = await q.all<{ name: string; has_unique_perms: boolean; share_scope: number }>(`SELECT name, has_unique_perms, share_scope FROM item WHERE name IN ('Projects', 'Budget.xlsx', 'Plan #1.docx') ORDER BY name`);
    expect(items).toEqual([
      { name: "Budget.xlsx", has_unique_perms: false, share_scope: 0 },
      { name: "Plan #1.docx", has_unique_perms: true, share_scope: 3 },
      { name: "Projects", has_unique_perms: true, share_scope: 2 },
    ]);

    // Owners: the SharePoint Owners group contains the M365 group's *owners* claim, which expands to Ann only.
    const owners = await q.all<{ who: string }>(
      `SELECT m.display_name who FROM closure c JOIN principal g ON g.principal_key = c.group_key JOIN principal m ON m.principal_key = c.member_key
       WHERE g.display_name = 'Team A Owners' AND g.kind = 'sp_group' AND m.kind = 'user' ORDER BY 1`);
    expect(owners.map((o) => o.who)).toEqual(["Ann"]);
    // Sharing-link groups aren't listed as SharePoint groups (the links themselves are).
    expect((await q.all(`SELECT * FROM principal WHERE display_name LIKE 'SharingLinks.%'`)).length).toBe(0);
    // Throttled batch item was retried; the library was paged with odata.nextLink.
    expect(calls.filter((c) => c.includes("$batch") && !c.includes("sites/root")).length).toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => c.includes("p=2"))).toBe(true);
  });

  it("a site SharePoint refuses is counted as an error, the rest still scan", async () => {
    const { s, q } = await scan({ denySecret: true });
    expect(s.status).toBe("completed");
    expect(s.stats!.errors).toBe(1);
    expect((await q.all(`SELECT * FROM perm_grant`)).length).toBeGreaterThan(5);
  });

  it("stops asking SharePoint after repeated refusals and says what's missing", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const u = new URL(String(input));
      if (u.host.endsWith("sharepoint.com")) return json({ error_description: "Unsupported app only token." }, 401);
      return json({ value: [] });
    }) as typeof fetch;
    const src = new GraphTenantSource({ auth, logger: silentLogger, tenantName: "contoso", fetchImpl });
    const site = (n: number) => ({ ref: `s${n}`, url: `https://contoso.sharepoint.com/sites/s${n}`, title: `S${n}`, kind: "team" as const });
    for (let i = 0; i < 5; i++) await expect(src.permissions(site(i), [])).rejects.toThrow(/HTTP 401/);
    await expect(src.permissions(site(9), [])).rejects.toThrow(/certificate/);
  });
});

describe("incremental permissions", () => {
  it("re-checks only items Graph flags or that were unique, and keeps the rest", async () => {
    const root = mkdtempSync(join(tmpdir(), "soda-perm-inc-"));
    const blobs = new FsBlobStore(join(root, "lake"));
    const meta = new SqliteMetaStore(join(root, "meta.db"));
    const t = fakeTenant();
    const run = (scanId: string, mode: "full" | "incremental") =>
      runScan({ scanId, meta, blobs, workDir: join(root, "work"), logger: silentLogger, depth: ["structure", "content", "permissions"], mode, scope: { kind: "all" }, trigger: "test", requestedBy: "t", source: new GraphTenantSource({ auth, logger: silentLogger, tenantName: "contoso", fetchImpl: t.fetchImpl }) });
    expect((await run("20261217T090000Z-inc001", "full")).status).toBe("completed");
    const before = t.calls.length;
    const s2 = await run("20261218T090000Z-inc002", "incremental");
    expect(s2.error).toBeUndefined();
    const calls = t.calls.slice(before);
    // No library paging: just the two changed items, looked up by list item ID.
    expect(calls.some((c) => c.includes("$top=5000"))).toBe(false);
    expect(calls.filter((c) => c.includes("$filter")).length).toBe(1);

    const scanId = "20261218T090000Z-inc002";
    const manifest = snapshotManifestSchema.parse(JSON.parse((await blobs.getText(`scans/${scanId}/manifest.json`))!));
    const q = new DuckDbQueryStore();
    await q.open(join(root, "lake", "scans", scanId), manifest);
    const grants = async (like: string) =>
      (await q.all<{ who: string; role: string }>(`SELECT p.display_name who, g.role FROM perm_grant g JOIN securable s USING (securable_key) JOIN principal p USING (principal_key) WHERE s.kind = 'item' AND s.url LIKE '${like}' ORDER BY 1, 2`)).map((r) => `${r.who}: ${r.role}`);
    expect(await grants("%/Projects")).toEqual(["Bob: Edit"]); // not re-checked: kept from the full scan
    expect(await grants("%Budget.xlsx")).toEqual(["Ann: Read"]); // newly shared
    expect(await grants("%Plan #1.docx")).toEqual(["Xavier (guest): Edit"]); // re-checked, unchanged
    expect((await q.all(`SELECT * FROM securable WHERE kind = 'list'`)).length).toBe(1); // library permissions re-read
    const links = await q.all<{ name: string; scope: string }>(`SELECT i.name, l.scope FROM sharing_link l JOIN securable s USING (securable_key) JOIN item i USING (item_key) ORDER BY 1, 2`);
    expect(links).toEqual([{ name: "Plan #1.docx", scope: "anonymous" }, { name: "Plan #1.docx", scope: "users" }, { name: "Projects", scope: "organization" }]);
    await q.close?.();
  });
});
