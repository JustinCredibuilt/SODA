import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, type Caller } from "@soda/core";
import { createRuntime, type Runtime } from "@soda/runtime";
import { operations } from "@soda/service";
import { SyntheticTenantSource, runScan, type TenantSource } from "@soda/scanner";

const who: Caller = { id: "t", displayName: "t", roles: new Set(["admin"]), via: "cli" };
const T0 = "2026-01-10T00:00:00.000Z";
const T1 = "2026-12-14T00:00:00.000Z";

function runtime(prefix: string): Runtime {
  const home = mkdtempSync(join(tmpdir(), prefix));
  return createRuntime({ component: "test", logger: silentLogger, config: { home, sqliteFile: join(home, "meta.db"), fsRoot: join(home, "lake"), queueDir: join(home, "queue"), cacheDir: join(home, "cache"), tempDir: join(home, "work"), metaStore: "sqlite", blobStore: "fs", scanLauncher: "local", snapshotPollSeconds: 0 } });
}

interface World {
  sites: any[];
  items: Record<string, any[]>;
  perms: Record<string, any>;
  people: any[];
  members: any[];
}
/** A hand-written tenant, read in full each time. */
const source = (w: World): TenantSource =>
  ({
    describe: () => ({ authMode: "synthetic", identity: "test", tenant: "t" }),
    counters: () => ({ apiCalls: 0, throttledSeconds: 0 }),
    async *principals() { yield* w.people; },
    async *memberships() { yield* w.members; },
    async *sites() { yield* w.sites; },
    drives: async (s: any) => s.drives,
    items: async (d: any) => ({ reset: true, deltaLink: () => undefined, pages: (async function* () { yield w.items[d.ref] ?? []; })() }),
    permissions: async (s: any) => ({ principals: [], memberships: [], securables: [], grants: [], links: [], ...w.perms[s.ref] }),
  }) as unknown as TenantSource;

const site = (ref: string, drives: string[], more = {}) => ({ ref, url: `https://t/${ref}`, title: ref, kind: "team", ownerRef: "ann", drives: drives.map((d) => ({ ref: d, name: `lib ${d}`, siteRef: ref, webUrl: `https://t/${ref}/${d}` })), ...more });
const root = (d: string) => ({ ref: `${d}-root`, isRoot: true, isFolder: true, name: "root", createdAt: T0, modifiedAt: T0 });
const folder = (d: string, ref: string, parent = "root") => ({ ref, parentRef: parent === "root" ? `${d}-root` : parent, isFolder: true, name: ref, createdAt: T0, modifiedAt: T0 });
const file = (d: string, ref: string, parent = "root", more = {}) => ({ ref, parentRef: parent === "root" ? `${d}-root` : parent, isFolder: false, name: `${ref}.docx`, size: 100, createdAt: T0, modifiedAt: T0, createdBy: { ref: "ann" }, modifiedBy: { ref: "ann" }, hash: `h-${ref}`, ...more });
const person = (ref: string, more = {}) => ({ ref, kind: "user", entraId: ref, displayName: ref, upn: `${ref}@t`, isExternal: false, accountEnabled: true, ...more });
const sitePerm = (s: string) => ({ ref: s, kind: "site", url: `https://t/${s}` });

const before: World = {
  people: [person("ann"), person("bob"), { ref: "grp", kind: "group_security", displayName: "Group", isExternal: false }],
  members: [{ groupRef: "grp", memberRef: "ann", isOwner: true }],
  sites: [site("alpha", ["a1", "a2"]), site("locks", ["l1"]), site("gone", ["g1"])],
  items: {
    a1: [root("a1"), folder("a1", "docs"), folder("a1", "old"), folder("a1", "deep", "old"), file("a1", "stay"), file("a1", "edit"), file("a1", "ren"), file("a1", "mov"), file("a1", "del"), file("a1", "o1", "old"), file("a1", "o2", "deep"), file("a1", "indocs", "docs")],
    a2: [root("a2"), file("a2", "x")],
    l1: [root("l1"), file("l1", "locked1"), file("l1", "locked2")],
    g1: [root("g1"), file("g1", "gfile")],
  },
  perms: {
    alpha: {
      securables: [sitePerm("alpha"), { ref: "i:edit", kind: "item", driveRef: "a1", itemRef: "edit" }],
      grants: [{ securableRef: "alpha", principalRef: "ann", role: "Full Control" }, { securableRef: "alpha", principalRef: "grp", role: "Read" }, { securableRef: "i:edit", principalRef: "ann", role: "Edit" }],
      links: [{ securableRef: "i:edit", scope: "organization", type: "view", createdByRef: "ann", createdAt: T0 }, { securableRef: "i:edit", scope: "users", type: "view", createdByRef: "ann", createdAt: T0 }],
    },
    locks: { securables: [sitePerm("locks")], grants: [{ securableRef: "locks", principalRef: "ann", role: "Full Control" }] },
    gone: { securables: [sitePerm("gone")], grants: [{ securableRef: "gone", principalRef: "ann", role: "Full Control" }] },
  },
};
const after: World = {
  people: [person("ann"), person("bob", { accountEnabled: false }), person("gus", { kind: "guest", isExternal: true }), before.people[2]],
  members: [{ groupRef: "grp", memberRef: "ann", isOwner: false }, { groupRef: "grp", memberRef: "gus", isOwner: false }],
  sites: [site("alpha", ["a1", "a2"], { title: "Alpha 2", ownerRef: "bob" }), site("locks", ["l1"], { status: "locked" }), site("fresh", ["f1"])],
  items: {
    a1: [root("a1"), folder("a1", "docs"), folder("a1", "newf"), file("a1", "stay"), file("a1", "edit", "root", { size: 250, modifiedAt: T1, modifiedBy: { ref: "bob" }, hash: "h2" }), file("a1", "ren", "root", { name: "renamed.docx" }), file("a1", "mov", "docs"), file("a1", "indocs", "docs"), file("a1", "n1", "newf", { createdAt: T1, size: 40 }), file("a1", "n2", "docs", { createdAt: T1 })],
    a2: before.items.a2!,
    f1: [root("f1"), file("f1", "ffile")],
  },
  perms: {
    alpha: {
      securables: [sitePerm("alpha"), { ref: "i:edit", kind: "item", driveRef: "a1", itemRef: "edit" }, { ref: "i:stay", kind: "item", driveRef: "a1", itemRef: "stay" }],
      grants: [{ securableRef: "alpha", principalRef: "ann", role: "Edit" }, { securableRef: "alpha", principalRef: "bob", role: "Full Control" }, { securableRef: "alpha", principalRef: "gus", role: "Limited Access" }, { securableRef: "i:edit", principalRef: "ann", role: "Edit" }, { securableRef: "i:stay", principalRef: "bob", role: "Read" }],
      links: [{ securableRef: "i:edit", scope: "organization", type: "view", createdByRef: "ann", createdAt: T0, expiresAt: "2027-01-01T00:00:00.000Z" }, { securableRef: "i:edit", scope: "anonymous", type: "edit", createdByRef: "bob", createdAt: T1 }],
    },
    fresh: { securables: [sitePerm("fresh")], grants: [{ securableRef: "fresh", principalRef: "ann", role: "Full Control" }] },
  },
};

const A = "20261213T090000Z-chg001";
const B = "20261214T090000Z-chg002";

describe("change log between scans", () => {
  let rt: Runtime;
  const scan = (scanId: string, w: World, depth: any[] = ["structure", "content", "permissions"]) =>
    runScan({ scanId, depth, mode: "full", scope: { kind: "all" }, trigger: "test", requestedBy: "test", source: source(w), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger });
  const call = (name: string, input: unknown = {}) => rt.service.invoke(name, input, who) as Promise<any>;
  const line = (r: any) => [r.category, r.action, r.name, r.what ?? r.principal ?? "", r.before_value ?? "", r.after_value ?? ""].join("|");
  const rows = async (input = {}) => (await call("scans.changes", { scanId: B, limit: 1000, ...input })).items;
  const ops: Record<string, unknown> = {};

  beforeAll(async () => {
    rt = runtime("soda-chg-");
    expect((await scan(A, before)).error).toBeUndefined();
    ops.first = await call("scans.diff", { scanId: A });
    const s = await scan(B, after);
    expect(s.error).toBeUndefined();
    ops.stats = s.stats;
  });
  afterAll(async () => rt?.close());

  it("the first scan has nothing to compare with", () => {
    expect(ops.first).toMatchObject({ available: false, reason: expect.stringMatching(/second scan/) });
  });

  it("logs each change once, with outer folders, libraries and sites standing in for their contents", async () => {
    const got = (await rows()).map(line).sort();
    expect(got).toEqual(
      [
        "site|renamed|Alpha 2|Title|alpha|Alpha 2",
        "site|changed|Alpha 2|Owner|ann|bob",
        "site|changed|locks|Status|ok|locked", // not two deleted files
        "site|added|fresh|||",
        "site|deleted|gone|||",
        "folder|deleted|old|||",
        "folder|added|newf|||",
        "file|modified|edit.docx|||",
        "file|renamed|renamed.docx||ren.docx|renamed.docx",
        "file|moved|mov.docx||/mov.docx|/docs/mov.docx",
        "file|added|n2.docx|||",
        "file|deleted|del.docx|||",
        "permission|changed|Alpha 2|ann|Full Control|Edit",
        "permission|granted|Alpha 2|bob||Full Control",
        "permission|revoked|Alpha 2|Group|Read|",
        "permission|unique|stay.docx||Inherited|Unique permissions",
        "link|added|edit.docx|||Anyone, edit, never expires",
        "link|changed|edit.docx||Organization, view, never expires|Organization, view, expires 2027-01-01",
        "link|deleted|edit.docx||Specific people, view, never expires|",
        "member|added|Group|gus||Member",
        "member|changed|Group|ann|Owner|Member",
        "person|added|gus|gus||Guest",
        "person|disabled|bob|bob|Enabled|Disabled",
      ].sort(),
    );
  });

  it("can list what's inside, and carries sizes and people", async () => {
    const all = await rows({ nested: true });
    const deleted = all.filter((r: any) => r.action === "deleted" && r.category === "file").map((r: any) => r.name).sort();
    expect(deleted).toEqual(["del.docx", "gfile.docx", "o1.docx", "o2.docx"]);
    expect(all.find((r: any) => r.name === "edit.docx" && r.action === "modified")).toMatchObject({ size_before: 100, size_after: 250, delta_bytes: 150, by_name: "bob" });
    expect(all.find((r: any) => r.name === "old")).toMatchObject({ files: 2, size_before: 200 });
    expect(all.some((r: any) => r.after_value === "Limited Access")).toBe(false);
    expect((ops.stats as any).changes).toEqual({ added: 3, modified: 1, deleted: 4, other: 20 });
  });

  it("filters, searches and pages", async () => {
    expect((await rows({ category: "file,folder", action: "deleted" })).map((r: any) => r.name).sort()).toEqual(["del.docx", "old"]);
    expect((await rows({ search: "GUS" })).length).toBe(2);
    await expect(call("scans.changes", { scanId: B, category: "file'); --" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(call("scans.changes", { scanId: "../../x" })).rejects.toMatchObject({ code: "VALIDATION" });
    for (const sort of ["log", "name", "site", "action", "size", "at", "by", "path"])
      for (const dir of ["asc", "desc"]) {
        const seen: number[] = [];
        let cursor: string | undefined;
        do {
          const p = await call("scans.changes", { scanId: B, sort, dir, limit: 5, cursor, nested: true });
          seen.push(...p.items.map((r: any) => r.change_key));
          cursor = p.nextCursor ?? undefined;
          expect(p.total).toBeGreaterThan(20);
        } while (cursor);
        expect(seen, `${sort} ${dir}`).toEqual((await rows({ sort, dir, nested: true })).map((r: any) => r.change_key));
      }
  });

  it("comparing two stored snapshots later gives the same log", async () => {
    const published = await rows({ nested: true });
    await rt.blobs.deletePrefix(`changes/${B}/`);
    rmSync(join(rt.config.tempDir, "changes"), { recursive: true, force: true });
    const both = await Promise.all([rows({ nested: true }), rows({ nested: true })]);
    expect(both[0]).toEqual(published);
    expect(both[1]).toEqual(published);
    expect(await call("scans.diff", { scanId: B })).toMatchObject({ available: true, fromScanId: A, permissionsCompared: true });
    // The open snapshot is untouched.
    expect((await call("sites.list", {})).total).toBe(3);
  });

  it("a scan that finds nothing new logs nothing, and one that skips permissions doesn't report them", async () => {
    const C = "20261215T090000Z-chg003";
    await scan(C, after);
    expect((await call("scans.changes", { scanId: C, nested: true })).items).toEqual([]);
    const D = "20261216T090000Z-chg004";
    const s = await scan(D, before, ["structure", "content"]);
    expect(s.error).toBeUndefined();
    const d = (await call("scans.changes", { scanId: D, nested: true, limit: 1000 })).items;
    expect(d.some((r: any) => r.category === "file")).toBe(true);
    expect(d.some((r: any) => r.category === "permission" || r.category === "link")).toBe(false);
  });

  it("reading a library's files for the first time isn't a change", async () => {
    const r2 = runtime("soda-chg-base-");
    const run = (scanId: string, depth: any[]) => runScan({ scanId, depth, mode: "incremental", scope: { kind: "all" }, trigger: "t", requestedBy: "t", source: source(before), meta: r2.meta, blobs: r2.blobs, workDir: r2.config.tempDir, logger: silentLogger });
    await run(A, ["structure"]);
    await run(B, ["structure", "content", "permissions"]);
    const d = (await r2.service.invoke("scans.changes", { scanId: B, nested: true }, who)) as any;
    expect(d.items.map(line)).toEqual([]);
    expect(await r2.service.invoke("scans.diff", { scanId: B }, who)).toMatchObject({ available: true, baselineLibraries: 4, permissionsCompared: false });
    await r2.close();
  });
});

describe("lists behind the figures", () => {
  let rt: Runtime;
  const call = (name: string, input: unknown = {}) => rt.service.invoke(name, input, who) as Promise<any>;
  beforeAll(async () => {
    rt = runtime("soda-list-");
    // Scanned "as of" a past date: lists must count back from the scan, not from today.
    await runScan({ scanId: A, depth: ["structure", "content", "permissions"], mode: "full", scope: { kind: "all" }, trigger: "t", requestedBy: "t", source: new SyntheticTenantSource({ items: 15_000 }), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger, asOf: new Date("2026-10-01T09:00:00Z") });
  });
  afterAll(async () => rt?.close());

  it("each bar's list has exactly the files and bytes the bar shows", async () => {
    await call("settings.update", { staleDays: 400 }); // changed after the scan: lists still follow the scan
    const siteKey = (await call("sites.list", { limit: 1 })).items[0].site_key;
    const d = await call("sites.get", { siteKey });
    expect(d.age.length).toBeGreaterThan(3);
    for (const a of d.age) {
      const l = await call("files.largest", { siteKey, age: a.id, limit: 1 });
      expect([l.total, l.totalBytes], a.bucket).toEqual([a.files, a.bytes]);
    }
    for (const t of d.fileTypes) {
      const l = await call("files.largest", { siteKey, ext: t.ext, limit: 1 });
      expect([l.total, l.totalBytes], t.ext).toEqual([t.files, t.bytes]);
    }
    const owned = (await call("sites.list", { limit: 200 })).items;
    for (const o of owned) expect((await call("sites.get", { siteKey: o.site_key })).owners.length).toBe(Math.min(50, o.owner_count));
    const stale = await call("files.largest", { siteKey, stale: true, limit: 1 });
    expect([stale.total, stale.totalBytes]).toEqual([d.site.stale_files, d.site.stale_bytes]);
    const all = await call("files.largest", { siteKey, limit: 1 });
    expect([all.total, all.totalBytes]).toEqual([d.site.file_count, d.site.file_bytes]);
  });

  it("snapshots made before asOf and staleDays were recorded still match their bars", async () => {
    const m = rt.snapshots.current()!;
    const keep = { asOf: m.asOf, staleDays: m.staleDays };
    delete m.asOf;
    delete m.staleDays;
    const o = await call("overview.get");
    for (const a of o.age) {
      const l = await call("files.largest", { age: a.id, limit: 1 });
      expect([l.total, l.totalBytes], a.bucket).toEqual([a.files, a.bytes]);
    }
    Object.assign(m, keep);
  });

  it("tenant trend has one row per scan", async () => {
    const t = await call("reports.trend");
    const o = await call("overview.get");
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ scan_id: A, storage_used: o.storage_used, files: o.files, sites: o.sites });
    expect(o.age.reduce((n: number, a: any) => n + a.files, 0)).toBe(o.files);
  });
});

it("no operation input clashes with the CLI's own flags (that would stop every CLI command)", () => {
  for (const o of operations) for (const k of Object.keys(o.input.shape)) expect(["all", "json", "csv", "help", "output", "format"], `${o.name}: ${k}`).not.toContain(k);
});
