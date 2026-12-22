import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScanLauncher, ScanRequestMessage } from "@soda/core";

/**
 * File-based scan request queue: one JSON file per request in a folder.
 * `soda worker` (or the collector with SODA_SCAN_LAUNCHER=local) picks them up.
 */
export class LocalScanLauncher implements ScanLauncher {
  constructor(private readonly dir: string) {}

  async send(message: ScanRequestMessage): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const name = `${Date.now().toString().padStart(15, "0")}-${message.scanId}.json`;
    const tmp = join(this.dir, `.${name}.tmp`);
    await writeFile(tmp, JSON.stringify(message), "utf8");
    await rename(tmp, join(this.dir, name)); // atomic publish
  }

  async receive(): Promise<{ message: unknown; ack: () => Promise<void> } | null> {
    await mkdir(this.dir, { recursive: true });
    const files = (await readdir(this.dir)).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
    for (const f of files) {
      const claimed = join(this.dir, `.${f}.claimed`);
      try {
        await rename(join(this.dir, f), claimed); // claim; fails if another worker got it
      } catch {
        continue;
      }
      const text = await readFile(claimed, "utf8");
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        message = { invalid: text.slice(0, 200) };
      }
      return { message, ack: () => rm(claimed, { force: true }) };
    }
    return null;
  }
}
