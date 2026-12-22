import { appendFile, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { SodaError, type BlobStore } from "@soda/core";

/** BlobStore on the local filesystem (dev, tests, self-hosted). */
export class FsBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string, private readonly auditFile?: string) {
    this.root = resolve(root);
  }

  private full(path: string): string {
    const p = resolve(this.root, path);
    if (p !== this.root && !p.startsWith(this.root + sep)) throw new SodaError("VALIDATION", `Path escapes store: ${path}`);
    return p;
  }

  async putFile(path: string, localFile: string): Promise<void> {
    const dest = this.full(path);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(localFile, dest);
  }

  async putText(path: string, text: string): Promise<void> {
    const dest = this.full(path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, text, "utf8");
  }

  async getToFile(path: string, localFile: string): Promise<void> {
    await mkdir(dirname(localFile), { recursive: true });
    try {
      await copyFile(this.full(path), localFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw SodaError.notFound(`Blob ${path}`);
      throw e;
    }
  }

  async getText(path: string): Promise<string | null> {
    try {
      return await readFile(this.full(path), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else out.push(relative(this.root, p).split(sep).join("/"));
      }
    };
    await walk(this.root);
    return out.filter((p) => p.startsWith(prefix)).sort();
  }

  async deletePrefix(prefix: string): Promise<number> {
    const files = await this.list(prefix);
    for (const f of files) await rm(this.full(f), { force: true });
    // tidy empty folder for "scans/<id>/" style prefixes
    if (prefix.endsWith("/")) {
      const dir = this.full(prefix);
      try {
        if ((await stat(dir)).isDirectory()) await rm(dir, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
    }
    return files.length;
  }

  async appendAuditLine(line: string): Promise<void> {
    const file = this.auditFile ?? join(this.root, "..", "audit", "audit.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, line.endsWith("\n") ? line : line + "\n", "utf8");
  }
}
