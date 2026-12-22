import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SodaError, silentLogger, type Caller, type Role } from "@soda/core";
import { createRuntime, type Runtime } from "@soda/runtime";
import { SyntheticTenantSource, processNextRequest, runScan } from "@soda/scanner";

const caller = (role: Role): Caller => ({ id: `test-${role}`, displayName: role, roles: new Set([role]), via: "cli" });
const admin = caller("admin");
const reader = caller("reader");

let rt: Runtime;

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "soda-svc-"));
  rt = createRuntime({ component: "test", logger: silentLogger, config: { home, sqliteFile: join(home, "meta.db"), fsRoot: join(home, "lake"), queueDir: join(home, "queue"), cacheDir: join(home, "cache"), tempDir: join(home, "work"), metaStore: "sqlite", blobStore: "fs", scanLauncher: "local" } });
  const scan = await runScan({ scanId: "20261214T090000Z-svc001", depth: ["structure", "content", "permissions"], mode: "full", scope: { kind: "all" }, trigger: "test", requestedBy: "test", source: new SyntheticTenantSource({ items: 30_000 }), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: silentLogger, asOf: new Date("2026-12-14T09:00:00Z") });
  expect(scan.status).toBe("completed");
});

afterAll(async () => rt?.close());

const call = (name: string, input: unknown = {}, who: Caller = reader) => rt.service.invoke(name, input, who) as Promise<any>;

describe("operations", () => {
  it("status and overview", async () => {
    const s = await call("status.get");
    expect(s.snapshot.scanId).toBe("20261214T090000Z-svc001");
    const o = await call("overview.get");
    expect(o.sites).toBeGreaterThan(20);
    expect(o.files).toBeGreaterThan(20_000);
    expect(o.topSites.length).toBe(10);
    expect(o.anyone_links).toBeGreaterThan(0);
    expect(o.stale_pct).toBeGreaterThan(0);
  });

  it("sites.list paginates without gaps or overlaps", async () => {
    const all: number[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const p = await call("sites.list", { limit: 7, cursor, sort: "storage" });
      total = p.total;
      all.push(...p.items.map((r: any) => r.site_key));
      cursor = p.nextCursor ?? undefined;
    } while (cursor);
    expect(all.length).toBe(total);
    expect(new Set(all).size).toBe(total);
    const onedrive = await call("sites.list", { kind: "onedrive", limit: 1000 });
    expect(onedrive.items.every((s: any) => s.kind === "onedrive")).toBe(true);
    const ownerless = await call("sites.list", { ownerless: "true" });
    expect(ownerless.items.every((s: any) => s.owner_count === 0)).toBe(true);
  });

  it("every sort, both directions, pages in the same order as one big page", async () => {
    const pageAll = async (name: string, input: Record<string, unknown>, key: string) => {
      const seen: unknown[] = [];
      let cursor: string | undefined;
      do {
        const p = await call(name, { ...input, limit: 7, cursor });
        seen.push(...p.items.map((r: any) => r[key]));
        cursor = p.nextCursor ?? undefined;
      } while (cursor && seen.length < 400);
      return seen;
    };
    const one = async (name: string, input: Record<string, unknown>, key: string) => (await call(name, { ...input, limit: 400 })).items.map((r: any) => r[key]);
    const site = (await call("sites.list", { limit: 1 })).items[0];
    const lib = (await call("sites.get", { siteKey: site.site_key })).libraries[0];
    const cases: [string, Record<string, unknown>, string, string[]][] = [
      ["sites.list", {}, "site_key", ["storage", "files", "stale", "title", "activity", "anyone", "external", "unique", "kind", "quota", "owners", "status", "url"]],
      ["items.children", { parentKey: lib.root_key }, "item_key", ["size", "name", "modified", "files", "modifiedBy", "perms", "sharing"]],
      ["sharing.links", {}, "link_key", ["created", "expires", "name", "site", "scope", "type", "createdBy", "password", "path"]],
      ["files.largest", { minMb: 1 }, "item_key", ["size", "name", "site", "modified", "modifiedBy", "path"]],
    ];
    for (const [name, input, key, sorts] of cases)
      for (const sort of sorts)
        for (const dir of ["asc", "desc"]) {
          const paged = await pageAll(name, { ...input, sort, dir }, key);
          expect(paged.length, `${name} ${sort} ${dir}`).toBeGreaterThan(1);
          expect(new Set(paged).size, `${name} ${sort} ${dir} has duplicates`).toBe(paged.length);
          const whole = await one(name, { ...input, sort, dir }, key);
          const n = Math.min(paged.length, whole.length);
          expect(paged.slice(0, n), `${name} ${sort} ${dir}`).toEqual(whole.slice(0, n));
        }
    // Direction really flips, and folders stay first both ways in the explorer
    const asc = await one("sites.list", { sort: "storage", dir: "asc" }, "storage_used");
    expect(asc[0]).toBeLessThanOrEqual(asc[asc.length - 1]);
    for (const dir of ["asc", "desc"]) {
      const kids = (await call("items.children", { parentKey: lib.root_key, sort: "name", dir, limit: 400 })).items;
      const firstFile = kids.findIndex((x: any) => !x.is_folder);
      expect(kids.slice(firstFile).every((x: any) => !x.is_folder), `folders first (${dir})`).toBe(true);
    }
  });

  it("site detail, explorer, item detail", async () => {
    const top = (await call("sites.list", { limit: 1 })).items[0];
    const site = await call("sites.get", { siteKey: top.site_key });
    expect(site.libraries.length).toBeGreaterThan(0);
    expect(site.age.length).toBeGreaterThan(0);
    const lib = site.libraries[0];
    const root = await call("items.children", { driveKey: lib.drive_key, limit: 20 });
    expect(root.items.length).toBeGreaterThan(0);
    // folders first when sorted by size
    const firstFile = root.items.findIndex((i: any) => !i.is_folder);
    expect(root.items.slice(firstFile === -1 ? root.items.length : firstFile).every((i: any) => !i.is_folder)).toBe(true);
    const folder = root.items.find((i: any) => i.is_folder);
    if (folder) {
      const kids = await call("items.children", { parentKey: folder.item_key, limit: 1000 });
      const sum = kids.items.reduce((a: number, k: any) => a + k.size, 0);
      expect(sum).toBe(folder.size);
    }
    const file = root.items.find((i: any) => !i.is_folder) ?? (await call("files.largest", { limit: 1 })).items[0];
    const detail = await call("items.get", { itemKey: file.item_key });
    expect(detail.item.site_title).toBeTruthy();
    expect(detail.access.inheritedFrom).toBeTruthy();
    expect(detail.access.principals.length).toBeGreaterThan(0);
  });

  it("storage reports", async () => {
    const largest = await call("files.largest", { limit: 5 });
    expect(largest.items[0].size).toBeGreaterThanOrEqual(largest.items[4].size);
    const p2 = await call("files.largest", { limit: 5, cursor: largest.nextCursor });
    expect(p2.items[0].size).toBeLessThanOrEqual(largest.items[4].size);
    expect((await call("files.stale")).items.length).toBeGreaterThan(0);
    expect((await call("files.duplicates", { minMb: 0 })).items.length).toBeGreaterThan(0);
    const types = await call("reports.filetypes");
    expect(types.items[0].bytes).toBeGreaterThan(0);
    const search = await call("items.search", { q: "budget" });
    expect(search.items.every((i: any) => i.name.toLowerCase().startsWith("budget"))).toBe(true);
    const growth = await call("sites.growth");
    expect(growth.note).toMatch(/two scans/);
  });

  it("access reports", async () => {
    const links = await call("sharing.links", { scope: "anonymous", limit: 10 });
    expect(links.total).toBeGreaterThan(0);
    expect(links.items.every((l: any) => l.scope === "anonymous")).toBe(true);
    const ext = await call("access.external");
    expect(ext.items.length).toBeGreaterThan(0);
    expect((await call("access.broken")).items.length).toBeGreaterThan(0);
    expect((await call("access.everyone")).items.length).toBeGreaterThan(0);
    const people = await call("people.search", { q: "alex" });
    expect(people.items.length).toBeGreaterThan(0);
    const ua = await call("access.user", { principalKey: people.items[0].principal_key, limit: 50 });
    expect(ua.person.display_name).toBeTruthy();
    expect(ua.summary.sites).toBeGreaterThan(0);
    expect(ua.items.length).toBeGreaterThan(0);
    expect((await call("people.departed")).items.length).toBeGreaterThan(0);
    const who = await call("access.who", { siteKey: (await call("sites.list", { limit: 1 })).items[0].site_key });
    expect(who.principals.length).toBeGreaterThan(0);
  });

  it("groups: search, browse and paging", async () => {
    const it = (await call("groups.search", { q: "it dep" })).items[0];
    expect(it).toMatchObject({ kind: "group_security", display_name: "IT Department", members: 6 });
    // Without text it lists every group, and pages join up without gaps or repeats.
    const all = await call("groups.search", { limit: 1000 });
    expect(all.items.length).toBe(all.total);
    const keys: number[] = [];
    for (let cursor: string | undefined; ; ) {
      const p = await call("groups.search", { limit: 7, cursor });
      keys.push(...p.items.map((g: any) => g.principal_key));
      if (!(cursor = p.nextCursor ?? undefined)) break;
    }
    expect(keys).toEqual(all.items.map((g: any) => g.principal_key));
    expect(all.items.some((g: any) => g.kind === "user" || g.kind === "guest")).toBe(false);
    const sp = await call("groups.search", { q: "owners", kind: "sharepoint" });
    expect(sp.items.every((g: any) => g.kind === "sp_group" && g.site_title)).toBe(true);
    expect((await call("groups.search", { q: "%_" })).items).toEqual([]);
  });

  it("group access agrees with who has access", async () => {
    const it = (await call("groups.search", { q: "IT Department" })).items[0];
    const a = await call("access.group", { principalKey: it.principal_key, limit: 1000 });
    expect(a.group.display_name).toBe("IT Department");
    expect(a.items.length).toBe(a.summary.sites + a.summary.libraries + a.summary.items);
    const site = a.items.find((x: any) => x.level === "site" && x.via === "Direct");
    const who = await call("access.who", { siteKey: site.site_key });
    expect(who.principals.find((p: any) => p.principal_key === it.principal_key)?.role).toBe(site.role);
    const alex = (await call("people.search", { q: "alex" })).items.find((p: any) => p.kind === "user");
    await expect(call("access.group", { principalKey: alex.principal_key })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("enforces roles and validates input", async () => {
    await expect(call("scans.request", {}, reader)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call("sites.get", { siteKey: "abc" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(call("sites.get", { siteKey: 999999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call("sites.list", { cursor: "garbage" })).rejects.toBeInstanceOf(SodaError);
    await expect(call("nope.nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("settings and saved views", async () => {
    const s = await call("settings.update", { staleDays: "730" }, admin);
    expect(s.staleDays).toBe(730);
    const v = await call("views.save", { name: "Big files", operation: "files.largest", params: { minMb: 100 } });
    expect((await call("views.list")).items.map((x: any) => x.viewId)).toContain(v.viewId);
    await call("views.delete", { viewId: v.viewId });
    const audit = await call("audit.list", {}, admin);
    expect(audit.items.some((a: any) => a.action === "settings.update")).toBe(true);
  });

  it("scan request → queue → worker → new snapshot", async () => {
    const req = await call("scans.request", { depth: "content", mode: "incremental" }, admin);
    expect(req.status).toBe("queued");
    const done = await processNextRequest({ meta: rt.meta, blobs: rt.blobs, launcher: rt.launcher, source: new SyntheticTenantSource({ items: 30_000, generation: 2 }), workDir: rt.config.tempDir, logger: silentLogger, asOf: new Date("2026-12-15T09:00:00Z") });
    expect(done?.status).toBe("completed");
    expect(done?.requestedBy).toBe("test-admin");
    const status = await call("status.get");
    expect(status.snapshot.scanId).toBe(req.scanId);
    const growth = await call("sites.growth");
    expect(growth.items.length).toBeGreaterThan(0);
    // a forged message with no queued scan is rejected
    await rt.launcher.send({ v: 1, scanId: "20261216T000000Z-forged", depth: ["structure"], mode: "full", scope: { kind: "all" }, requestedBy: "attacker" });
    const rejected = await processNextRequest({ meta: rt.meta, blobs: rt.blobs, launcher: rt.launcher, source: new SyntheticTenantSource({ items: 100 }), workDir: rt.config.tempDir, logger: silentLogger });
    expect(rejected).toBeNull();
  });

  it("deletes queued scan requests (admins only, queued only); the scanner then ignores the message", async () => {
    const req = await call("scans.request", { depth: "content" }, admin);
    await expect(call("scans.delete", { scanId: req.scanId }, reader)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await call("scans.delete", { scanId: req.scanId }, admin)).toEqual({ deleted: req.scanId });
    expect((await call("scans.list", {})).items.some((s: any) => s.scanId === req.scanId)).toBe(false);
    expect(await processNextRequest({ meta: rt.meta, blobs: rt.blobs, launcher: rt.launcher, source: new SyntheticTenantSource({ items: 100 }), workDir: rt.config.tempDir, logger: silentLogger })).toBeNull();
    const done = (await call("scans.list", {})).items.find((s: any) => s.status === "completed");
    await expect(call("scans.delete", { scanId: done.scanId }, admin)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(call("scans.delete", { scanId: "20261216T000000Z-nosuch" }, admin)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await call("audit.list", {}, admin)).items.some((a: any) => a.action === "scans.delete")).toBe(true);
  });

  it("people search ranks for type-ahead and takes one letter", async () => {
    const all = await call("people.search", { q: "a", limit: 100 });
    expect(all.items.length).toBeGreaterThan(0);
    const some = all.items.find((p: any) => p.display_name && p.display_name.length > 3);
    const prefix = some.display_name.slice(0, 2).toLowerCase();
    const r = (await call("people.search", { q: prefix, limit: 100 })).items;
    const firstNonPrefix = r.findIndex((p: any) => !(p.display_name ?? "").toLowerCase().startsWith(prefix));
    if (firstNonPrefix >= 0) expect(r.slice(firstNonPrefix).every((p: any) => !(p.display_name ?? "").toLowerCase().startsWith(prefix))).toBe(true);
    expect((await call("people.search", { q: "%_" })).items).toEqual([]); // wildcards are literal
  });
});
