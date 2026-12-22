import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, type Caller } from "@soda/core";
import { createRuntime, type Runtime } from "@soda/runtime";
import { runScan, type TenantSource } from "@soda/scanner";

const who: Caller = { id: "t", displayName: "t", roles: new Set(["reader"]), via: "cli" };
const group = (ref: string, kind: string, displayName: string, more = {}) => ({ ref, kind, displayName, isExternal: false, ...more });
const user = (ref: string) => ({ ref, kind: "user", entraId: ref, displayName: ref, upn: `${ref}@t`, isExternal: false, accountEnabled: true });
const site = (ref: string) => ({ ref, url: `https://t/${ref}`, title: ref, kind: "team", ownerRef: "ann", drives: [{ ref: `${ref}-d`, name: "Documents", siteRef: ref, webUrl: `https://t/${ref}/d` }] });
const securable = (ref: string) => ({ ref, kind: "site", url: `https://t/${ref}` });

/** Payroll (Ann) is inside Finance (Bob), which is a member of alpha's SharePoint group. */
const source = {
  describe: () => ({ authMode: "synthetic", identity: "test", tenant: "t" }),
  counters: () => ({ apiCalls: 0, throttledSeconds: 0 }),
  async *principals() {
    yield* [user("ann"), user("bob"), group("fin", "group_security", "Finance"), group("pay", "group_security", "Payroll"), group("idle", "group_m365", "Idle")];
  },
  async *memberships() {
    yield* [{ groupRef: "pay", memberRef: "ann", isOwner: false }, { groupRef: "fin", memberRef: "bob", isOwner: false }, { groupRef: "fin", memberRef: "pay", isOwner: false }];
  },
  async *sites() {
    yield* [site("alpha"), site("beta"), site("gamma")];
  },
  drives: async (s: any) => s.drives,
  items: async (d: any) => ({ reset: true, deltaLink: () => undefined, pages: (async function* () { yield [{ ref: `${d.ref}-root`, isRoot: true, isFolder: true, name: "root" }]; })() }),
  permissions: async (s: any) => ({
    ...{ principals: [], memberships: [], grants: [] },
    securables: [securable(s.ref)],
    links: [],
    ...(s.ref === "alpha"
      ? {
          principals: [group("sp-a", "sp_group", "Alpha Members", { loginName: "Alpha Members", siteRef: "alpha" }), group("sp-link", "sp_group", "Sharing link (organization, view)", { loginName: "SharingLinks.x.OrganizationView.y", siteRef: "alpha" })],
          memberships: [{ groupRef: "sp-a", memberRef: "fin", isOwner: false }],
          grants: [{ securableRef: "alpha", principalRef: "sp-a", role: "Edit" }, { securableRef: "alpha", principalRef: "fin", role: "Read" }],
        }
      : s.ref === "beta"
        ? { grants: [{ securableRef: "beta", principalRef: "fin", role: "Read" }] }
        : { grants: [{ securableRef: "gamma", principalRef: "claim:eeeu", role: "Read" }], principals: [group("claim:eeeu", "claim", "Everyone except external users", { loginName: "c:0-.f|rolemanager|spo-grid-all-users/t" })] }),
  }),
} as unknown as TenantSource;

describe("group access through nested groups", () => {
  let rt: Runtime;
  const call = (name: string, input: unknown = {}) => rt.service.invoke(name, input, who) as Promise<any>;
  const access = async (name: string) => {
    const g = (await call("groups.search", { q: name })).items[0];
    const a = await call("access.group", { principalKey: g.principal_key });
    return { group: a.group, summary: a.summary, rows: a.items.map((x: any) => `${x.location}: ${x.role} via ${x.via}`) };
  };

  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), "soda-grp-"));
    rt = createRuntime({ component: "test", logger: silentLogger, config: { home, sqliteFile: join(home, "meta.db"), fsRoot: join(home, "lake"), queueDir: join(home, "queue"), cacheDir: join(home, "cache"), tempDir: join(home, "work"), metaStore: "sqlite", blobStore: "fs", scanLauncher: "local" } });
    const s = await runScan({ scanId: "20261214T090000Z-grp001", depth: ["structure", "content", "permissions"], mode: "full", scope: { kind: "all" }, trigger: "test", requestedBy: "test", source, meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger });
    expect(s.error).toBeUndefined();
  });
  afterAll(async () => rt?.close());

  it("follows an Entra group into SharePoint groups and keeps the highest role", async () => {
    const f = await access("Finance");
    expect(f.rows).toEqual(["alpha: Edit via Alpha Members", "beta: Read via Direct"]);
    expect(f.summary).toMatchObject({ sites: 2, libraries: 0, items: 0 });
    expect(f.group.members).toBe(2); // Bob, and Ann through Payroll
  });

  it("follows more than one level, upwards only", async () => {
    expect((await access("Payroll")).rows).toEqual(["alpha: Edit via Alpha Members", "beta: Read via Finance"]);
    expect((await access("Alpha Members")).rows).toEqual(["alpha: Edit via Direct"]); // not beta, which only Finance reaches
  });

  it("looks up the Everyone claim, and doesn't count it as every group's access", async () => {
    expect((await access("Everyone except")).rows).toEqual(["gamma: Read via Direct"]);
    expect((await access("Idle")).rows).toEqual([]);
  });

  it("doesn't list sharing-link groups", async () => {
    expect((await call("groups.search")).items.map((g: any) => g.display_name)).toEqual(["Alpha Members", "Everyone except external users", "Finance", "Idle", "Payroll"]);
  });
});
