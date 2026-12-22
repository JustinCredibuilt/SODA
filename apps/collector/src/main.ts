/**
 * Scanner container entry point (Azure Container Apps Job, Compose, or a scheduled task).
 *   SODA_SCAN_TRIGGER=queue          → process one queued request ("Scan now"), then exit
 *   SODA_SCAN_TRIGGER=<schedule>     → run a scheduled scan with SODA_SCAN_DEPTH / SODA_SCAN_MODE
 * Exit code 0 = success or nothing to do; 1 = the scan failed (the job shows as failed).
 */
import { newScanId, scanDepths, scanModes, type ScanDepth, type ScanMode } from "@soda/core";
import { createRuntime } from "@soda/runtime";
import { processNextRequest, runScan } from "@soda/scanner";

const rt = createRuntime({ component: "collector" });
const trigger = process.env.SODA_SCAN_TRIGGER ?? "manual";
let ok = true;

try {
  if (trigger === "queue") {
    const scan = await processNextRequest({ meta: rt.meta, blobs: rt.blobs, launcher: rt.launcher, source: rt.source(), workDir: rt.config.tempDir, logger: rt.logger, memoryLimit: rt.config.duckdbMemory });
    if (!scan) rt.logger.info("no valid request on the queue");
    ok = !scan || scan.status === "completed" || scan.status === "skipped";
  } else {
    const depth = [...new Set(["structure", ...(process.env.SODA_SCAN_DEPTH ?? "structure,content").split(",").map((d) => d.trim())])] as ScanDepth[];
    const mode = (process.env.SODA_SCAN_MODE ?? "incremental") as ScanMode;
    if (!depth.every((d) => scanDepths.includes(d)) || !scanModes.includes(mode)) throw new Error(`Bad SODA_SCAN_DEPTH/SODA_SCAN_MODE: ${depth} ${mode}`);
    const scan = await runScan({ scanId: newScanId(), depth, mode, scope: { kind: "all" }, trigger, requestedBy: `schedule:${trigger}`, source: rt.source(), meta: rt.meta, blobs: rt.blobs, workDir: rt.config.tempDir, logger: rt.logger, memoryLimit: rt.config.duckdbMemory });
    ok = scan.status === "completed" || scan.status === "skipped";
  }
} catch (e) {
  rt.logger.error("collector failed", { err: e });
  ok = false;
} finally {
  await rt.close();
}
process.exit(ok ? 0 : 1);
