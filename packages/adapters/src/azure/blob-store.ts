import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { BlobServiceClient, RestError, type ContainerClient } from "@azure/storage-blob";
import type { TokenCredential } from "@azure/identity";
import { SodaError, type BlobStore } from "@soda/core";

export interface AzureBlobStoreOptions {
  endpoint?: string; // https://<account>.blob.core.windows.net
  credential?: TokenCredential;
  connectionString?: string; // dev/test (Azurite) only
  container: string; // soda-lake
  auditContainer?: string; // soda-audit (write-once, append blobs)
  createContainers?: boolean; // dev/test only
}

/** BlobStore on Azure Blob Storage. Writes need Blob Data Contributor; reads need Reader. */
export class AzureBlobStore implements BlobStore {
  private readonly svc: BlobServiceClient;
  private readonly c: ContainerClient;
  private readonly audit?: ContainerClient;
  private ready: Promise<void> | null = null;

  constructor(private readonly o: AzureBlobStoreOptions) {
    this.svc = o.connectionString ? BlobServiceClient.fromConnectionString(o.connectionString) : new BlobServiceClient(o.endpoint!, o.credential!);
    this.c = this.svc.getContainerClient(o.container);
    if (o.auditContainer) this.audit = this.svc.getContainerClient(o.auditContainer);
  }

  private async init() {
    if (!this.o.createContainers) return;
    this.ready ??= Promise.all([this.c.createIfNotExists(), this.audit?.createIfNotExists()]).then(() => undefined);
    await this.ready;
  }

  async putFile(path: string, localFile: string): Promise<void> {
    await this.init();
    await this.c.getBlockBlobClient(path).uploadFile(localFile, { blockSize: 8 * 1024 * 1024, concurrency: 4 });
  }

  async putText(path: string, text: string): Promise<void> {
    await this.init();
    await this.c.getBlockBlobClient(path).upload(text, Buffer.byteLength(text), { blobHTTPHeaders: { blobContentType: "application/json" } });
  }

  async getToFile(path: string, localFile: string): Promise<void> {
    await this.init();
    await mkdir(dirname(localFile), { recursive: true });
    try {
      await this.c.getBlobClient(path).downloadToFile(localFile);
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 404) throw SodaError.notFound(`Blob ${path}`);
      throw e;
    }
  }

  async getText(path: string): Promise<string | null> {
    await this.init();
    try {
      const buf = await this.c.getBlobClient(path).downloadToBuffer();
      return buf.toString("utf8");
    } catch (e) {
      if (e instanceof RestError && e.statusCode === 404) return null;
      throw e;
    }
  }

  async list(prefix: string): Promise<string[]> {
    await this.init();
    const out: string[] = [];
    for await (const b of this.c.listBlobsFlat({ prefix })) out.push(b.name);
    return out.sort();
  }

  async deletePrefix(prefix: string): Promise<number> {
    const names = await this.list(prefix);
    for (const n of names) await this.c.deleteBlob(n, { deleteSnapshots: "include" }).catch((e) => (e instanceof RestError && e.statusCode === 404 ? undefined : Promise.reject(e)));
    return names.length;
  }

  /** One append blob per UTC day in the write-once audit container. */
  async appendAuditLine(line: string): Promise<void> {
    if (!this.audit) return;
    await this.init();
    const d = new Date();
    const name = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}.jsonl`;
    const blob = this.audit.getAppendBlobClient(name);
    await blob.createIfNotExists({ blobHTTPHeaders: { blobContentType: "application/x-ndjson" } });
    const data = line.endsWith("\n") ? line : line + "\n";
    await blob.appendBlock(data, Buffer.byteLength(data));
  }
}
