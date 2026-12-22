import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, type BlobStore, type MetaStore, type Scan, type ScanLauncher } from "@soda/core";
import { AzureBlobStore, AzureQueueLauncher, AzureTableMetaStore, DuckDbQueryStore, FsBlobStore, LocalScanLauncher, SqliteMetaStore } from "@soda/adapters";
import { SyntheticTenantSource, runScan } from "@soda/scanner";
import { SnapshotManager } from "@soda/service";

/**
 * Port contract tests: the same suite runs against every adapter, so the local stack and Azure
 * behave identically. Azure adapters run against Azurite (the official storage emulator).
 */
const AZURITE = "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;QueueEndpoint=http://127.0.0.1:10001/devstoreaccount1;TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;";
let azurite: ChildProcess | undefined;
const root = mkdtempSync(join(tmpdir(), "soda-contract-"));

beforeAll(async () => {
  azurite = spawn("node_modules/.bin/azurite", ["--silent", "--inMemoryPersistence", "--skipApiVersionCheck", "--loose", "--disableTelemetry"], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch("http://127.0.0.1:10002/devstoreaccount1/Tables");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("Azurite didn't start");
}, 30_000);

afterAll(() => {
  azurite?.kill();
});

const metaStores: [string, () => MetaStore][] = [
  ["sqlite", () => new SqliteMetaStore(join(root, `m-${Math.random()}.db`))],
  ["azure-table", () => new AzureTableMetaStore({ connectionString: AZURITE, createTables: true })],
];

describe.each(metaStores)("MetaStore contract: %s", (_name, make) => {
  const scan = (id: string): Scan => ({ scanId: id, status: "queued", trigger: "t", requestedBy: "u", depth: ["structure"], mode: "full", scope: { kind: "all" }, createdAt: new Date().toISOString() });

  it("scans: put/get/list newest first with paging", async () => {
    const m = make();
    const ids = ["20261201T010000Z-aaaaaa", "20261203T010000Z-cccccc", "20261202T010000Z-bbbbbb"].map((x) => `${x.slice(0, 16)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 23));
    for (const id of ids) await m.putScan(scan(id));
    const sorted = [...ids].sort().reverse();
    const list = (await m.listScans(100)).map((s) => s.scanId).filter((id) => ids.includes(id));
    expect(list).toEqual(sorted);
    const after = (await m.listScans(100, sorted[0])).map((s) => s.scanId).filter((id) => ids.includes(id));
    expect(after).toEqual(sorted.slice(1));
    await m.putScan({ ...scan(ids[0]!), status: "completed" });
    expect((await m.getScan(ids[0]!))?.status).toBe("completed");
    expect(await m.getScan("20200101T000000Z-zzzzzz")).toBeNull();
    await m.deleteScan(ids[1]!);
    expect(await m.getScan(ids[1]!)).toBeNull();
    await m.deleteScan("20200101T000000Z-zzzzzz"); // deleting a missing scan is fine
  });

  it("state: ETag-guarded updates", async () => {
    const m = make();
    const key = `k-${Math.random()}`;
    await m.setState(key, "a");
    const s = (await m.getState(key))!;
    await m.setState(key, "b", s.etag);
    await expect(m.setState(key, "c", s.etag)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await m.getState(key))!.value).toBe("b");
  });

  it("locks: exclusive, renewable, expire", async () => {
    const m = make();
    const name = `lock-${Math.random()}`;
    const l = await m.acquireLock(name, "a", 60);
    expect(l).not.toBeNull();
    expect(await m.acquireLock(name, "b", 60)).toBeNull();
    const r = await m.renewLock(l!, 60);
    await expect(m.renewLock(l!, 60)).rejects.toMatchObject({ code: "CONFLICT" });
    await m.releaseLock(r);
    const short = await m.acquireLock(name, "c", 1);
    expect(short).not.toBeNull();
    await new Promise((res) => setTimeout(res, 1200));
    expect(await m.acquireLock(name, "d", 60)).not.toBeNull();
  });

  it("drive state, settings, views, audit, tasks", async () => {
    const m = make();
    await m.putDriveStates([{ driveGraphId: "b!abc/def#x", siteGraphId: "s", deltaLink: "https://x?token=1" }]);
    expect((await m.getDriveState("b!abc/def#x"))?.deltaLink).toBe("https://x?token=1");
    await m.putSettings({ ...(await m.getSettings()), staleDays: 400 });
    expect((await m.getSettings()).staleDays).toBe(400);
    const user = `user-${Math.random()}`;
    await m.putView({ userId: user, viewId: "v1", name: "n", operation: "sites.list", params: { a: 1 }, createdAt: "x" });
    expect((await m.listViews(user)).length).toBe(1);
    await m.deleteView(user, "v1");
    expect((await m.listViews(user)).length).toBe(0);
    await m.appendAudit({ at: new Date().toISOString(), actor: "me", via: "test", action: `act-${user}` });
    expect((await m.listAudit(50)).some((a) => a.action === `act-${user}`)).toBe(true);
    const sid = `s-${Math.random().toString(36).slice(2)}`;
    await m.putTasks([{ scanId: sid, taskId: "001", kind: "site", state: "pending", attempt: 0 }]);
    const [t] = await m.listTasks(sid);
    const t2 = await m.updateTask({ ...t!, state: "running" });
    await expect(m.updateTask({ ...t!, state: "done" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await m.updateTask({ ...t2, state: "done" })).state).toBe("done");
  });
});

const blobStores: [string, () => BlobStore][] = [
  ["fs", () => new FsBlobStore(join(root, `b-${Math.random()}`))],
  ["azure-blob", () => new AzureBlobStore({ connectionString: AZURITE, container: `lake${Math.random().toString(36).slice(2, 8)}`, auditContainer: "audit", createContainers: true })],
];

describe.each(blobStores)("BlobStore contract: %s", (_name, make) => {
  it("put/get/list/delete", async () => {
    const b = make();
    const local = join(root, `f-${Math.random()}.bin`);
    writeFileSync(local, Buffer.alloc(3_000_000, 7));
    await b.putFile("scans/1/item.parquet", local);
    await b.putText("scans/1/manifest.json", '{"a":1}');
    await b.putText("scans/2/manifest.json", "{}");
    expect(await b.list("scans/1/")).toEqual(["scans/1/item.parquet", "scans/1/manifest.json"]);
    expect(await b.getText("scans/1/manifest.json")).toBe('{"a":1}');
    expect(await b.getText("nope.json")).toBeNull();
    const back = join(root, `g-${Math.random()}.bin`);
    await b.getToFile("scans/1/item.parquet", back);
    expect(readFileSync(back).length).toBe(3_000_000);
    await expect(b.getToFile("missing", back)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await b.deletePrefix("scans/1/")).toBe(2);
    expect(await b.list("scans/")).toEqual(["scans/2/manifest.json"]);
    await b.appendAuditLine?.('{"x":1}');
    await b.appendAuditLine?.('{"x":2}');
  });
});

const launchers: [string, () => ScanLauncher][] = [
  ["local", () => new LocalScanLauncher(join(root, `q-${Math.random()}`))],
  ["azure-queue", () => new AzureQueueLauncher({ connectionString: AZURITE, queue: `q${Math.random().toString(36).slice(2, 8)}`, createQueue: true })],
];

describe.each(launchers)("ScanLauncher contract: %s", (_name, make) => {
  it("send/receive/ack in order, once", async () => {
    const q = make();
    const msg = (n: number) => ({ v: 1 as const, scanId: `20261216T00000${n}Z-abcdef`, depth: ["structure" as const], mode: "full" as const, scope: { kind: "all" as const }, requestedBy: "u" });
    await q.send(msg(1));
    await q.send(msg(2));
    const a = await q.receive();
    expect((a!.message as { scanId: string }).scanId).toBe(msg(1).scanId);
    await a!.ack();
    const b = await q.receive();
    expect((b!.message as { scanId: string }).scanId).toBe(msg(2).scanId);
    await b!.ack();
    expect(await q.receive()).toBeNull();
  });
});

describe("end to end on Azure adapters (Azurite)", () => {
  it("scan → publish → snapshot manager → query", async () => {
    const meta = new AzureTableMetaStore({ connectionString: AZURITE, createTables: true });
    const container = `e2e${Math.random().toString(36).slice(2, 8)}`;
    const blobs = new AzureBlobStore({ connectionString: AZURITE, container, auditContainer: "audit", createContainers: true });
    // isolate from other tests sharing the Azurite tables
    await meta.setState("current_scan_id", "none");
    const s = await runScan({ scanId: "20261216T120000Z-azure1", depth: ["structure", "content", "permissions"], mode: "full", scope: { kind: "all" }, trigger: "test", requestedBy: "t", source: new SyntheticTenantSource({ items: 5_000 }), meta, blobs, workDir: join(root, "work"), logger: silentLogger });
    expect(s.error).toBeUndefined();
    const q = new DuckDbQueryStore();
    const mgr = new SnapshotManager({ meta, blobs, queries: q, cacheDir: join(root, "cache"), logger: silentLogger, pollSeconds: 0 });
    const m = await mgr.ensure();
    expect(m.scanId).toBe("20261216T120000Z-azure1");
    const [row] = await q.all<{ n: number }>("SELECT count(*) n FROM item");
    expect(row!.n).toBe(s.stats!.items);
    await q.close();
  });
});
