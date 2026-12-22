#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command, Option } from "commander";
// Quiet for one-off commands; services log normally.
if (!process.argv.some((a) => ["start", "serve", "worker"].includes(a))) process.env.SODA_LOG_LEVEL ??= "warn";
import { SodaError, newScanId, redact, scanDepths, scanModes, type ScanDepth, type ScanMode } from "@soda/core";
import { createRuntime, localCaller, settingsFilePath, type Runtime } from "@soda/runtime";
import { SyntheticTenantSource, listSnapshots, processNextRequest, runScan, runWorker, useSnapshot, type ScanSchedule } from "@soda/scanner";
import { inputJsonSchema } from "@soda/mcp";
import { operations } from "@soda/service";
import { doctor } from "./doctor.ts";
import { csv, render } from "./format.ts";
import { start } from "./start.ts";

const program = new Command("soda")
  .description("SODA — SharePoint & OneDrive Assessment\nEvery report is also available over HTTP (/api) and MCP. Config: environment variables (see docs).")
  .version(process.env.SODA_VERSION ?? "dev")
  .option("--home <dir>", "Local data folder (default ./.soda or SODA_HOME)")
  .showHelpAfterError();

let runtime: Runtime | null = null;
const rt = () => {
  if (!runtime) {
    applyHome();
    runtime = createRuntime({ component: "cli" });
  }
  return runtime;
};

const applyHome = () => {
  const home = program.opts().home as string | undefined;
  if (home) process.env.SODA_HOME = resolve(home);
};

const kebab = (s: string) => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

// ---------------------------------------------------------------------------
// One sub-command per operation: soda <group> <verb> [--options]
// ---------------------------------------------------------------------------
function addOperations() {
  const ops = operations;
  const groups = new Map<string, Command>();
  for (const op of ops) {
    const [group, verb] = op.name.split(".") as [string, string];
    let g = groups.get(group);
    if (!g) {
      g = program.command(group).description(`${group} operations`);
      groups.set(group, g);
    }
    const cmd = g.command(verb).description(op.summary + (op.description ? `\n${op.description}` : "") + (op.role === "admin" ? "\n(requires admin)" : ""));
    const schema = inputJsonSchema(op) as { properties?: Record<string, { type?: string; description?: string; enum?: string[]; default?: unknown; anyOf?: unknown[] }> };
    for (const [name, p] of Object.entries(schema.properties ?? {})) {
      const flag = `--${kebab(name)}`;
      const desc = [p.description, p.enum ? `one of: ${p.enum.join(", ")}` : "", p.default !== undefined ? `(default ${JSON.stringify(p.default)})` : ""].filter(Boolean).join(" ");
      cmd.addOption(p.type === "boolean" ? new Option(flag, desc) : new Option(`${flag} <value>`, desc));
    }
    cmd.addOption(new Option("--json", "Print raw JSON"));
    cmd.addOption(new Option("--csv", "Print rows as CSV (list operations)"));
    cmd.addOption(new Option("--all", "Follow nextCursor and return every row (list operations)"));
    cmd.action(async (opts: Record<string, unknown>) => {
      const { json, csv: asCsv, all, ...raw } = opts;
      const input: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (v === undefined) continue;
        if (typeof v === "string" && /^[[{]/.test(v.trim())) {
          try {
            input[k] = JSON.parse(v);
            continue;
          } catch {
            /* plain string */
          }
        }
        input[k] = v;
      }
      const caller = localCaller("cli");
      let result = (await rt().service.invoke(op.name, input, caller)) as Record<string, unknown>;
      if (all && Array.isArray(result.items)) {
        const items = [...(result.items as unknown[])];
        while (result.nextCursor) {
          result = (await rt().service.invoke(op.name, { ...input, limit: 1000, cursor: result.nextCursor }, caller)) as Record<string, unknown>;
          items.push(...(result.items as unknown[]));
        }
        result = { ...result, items, nextCursor: null };
      }
      if (asCsv && Array.isArray(result.items)) {
        out(csv(result.items as Record<string, unknown>[], op.columns));
        await rt().service.auditExport(caller, op.name, input, (result.items as unknown[]).length);
      } else if (json || !process.stdout.isTTY) out(JSON.stringify(result, null, 2));
      else out(render(result, op.columns));
    });
  }
}

// ---------------------------------------------------------------------------
// Operational commands
// ---------------------------------------------------------------------------
program
  .command("scan")
  .description("Run a scan now, in this process (no queue). Reads your Microsoft 365 tenant (configure it first: soda init, soda doctor); --synthetic for demo data")
  .option("--depth <list>", `Comma list of ${scanDepths.join(",")}`, "structure,content")
  .option("--mode <mode>", scanModes.join(" | "), "incremental")
  .option("--scope <scope>", "all | sharepoint | onedrive", "all")
  .option("--synthetic", "Use the synthetic demo tenant regardless of SODA_SOURCE")
  .option("--items <n>", "Synthetic: approximate number of items", "50000")
  .option("--generation <n>", "Synthetic: data generation (2+ simulates changes since the previous scan)", "1")
  .action(async (o: { depth: string; mode: string; scope: string; synthetic?: boolean; items: string; generation: string }) => {
    const r = rt();
    const depth = [...new Set(["structure", ...o.depth.split(",").map((d) => d.trim())])] as ScanDepth[];
    for (const d of depth) if (!scanDepths.includes(d)) throw new SodaError("VALIDATION", `Unknown depth '${d}'`);
    const source = o.synthetic ? new SyntheticTenantSource({ items: Number(o.items), generation: Number(o.generation) }) : r.source();
    const scanId = newScanId();
    process.stderr.write(`Scanning (${depth.join(", ")}, ${o.mode}) as ${source.describe().identity}… scan ${scanId}\n`);
    const tick = setInterval(async () => {
      const s = await r.meta.getScan(scanId);
      if (s?.progress) process.stderr.write(`\r  ${s.progress.phase}: ${s.progress.sitesDone}/${s.progress.sitesTotal} sites, ${s.progress.items.toLocaleString()} items received, ${s.progress.itemsPerSecond}/s   `);
    }, 2000);
    const scan = await runScan({ scanId, depth, mode: o.mode as ScanMode, scope: { kind: o.scope as "all" }, trigger: "cli", requestedBy: localCaller("cli").id, source, meta: r.meta, blobs: r.blobs, workDir: r.config.tempDir, logger: r.logger, memoryLimit: r.config.duckdbMemory });
    clearInterval(tick);
    process.stderr.write("\n");
    out(render({ scanId: scan.scanId, status: scan.status, error: scan.error, ...scan.stats }));
    if (scan.status !== "completed") process.exitCode = 1;
  });

program
  .command("start")
  .description("Run SODA: the web app and the scanner together (laptop, server or single container)")
  .option("--open", "Open SODA in the browser once it's up")
  .action(async (o: { open?: boolean }) => {
    applyHome();
    process.exitCode = await start(o);
  });

program
  .command("init")
  .description("Create soda.env, the settings file, in the data folder")
  .action(() => {
    applyHome();
    const file = settingsFilePath(resolve(process.env.SODA_HOME ?? ".soda"));
    if (existsSync(file)) return out(`${file} already exists; nothing changed.`);
    const template = [resolve(dirname(process.argv[1]!), "soda.env.example"), resolve("soda.env.example")].find((f) => existsSync(f));
    if (!template) throw new SodaError("NOT_FOUND", "soda.env.example is missing from this installation");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    copyFileSync(template, file);
    out(`Created ${file}\nFill it in, then run: soda doctor --connect`);
  });

program
  .command("doctor")
  .description("Check the configuration and say what's missing. Never prints secrets")
  .option("--connect", "Also sign in to Microsoft 365 and check the granted permissions")
  .action(async (o: { connect?: boolean }) => {
    applyHome();
    const checks = await doctor(o);
    const mark = { ok: "  ok ", warn: " warn", fail: " FAIL" };
    for (const c of checks) out(`${mark[c.level]}  ${c.name.padEnd(20)} ${c.detail}`);
    if (checks.some((c) => c.level === "fail")) process.exitCode = 1;
  });

program
  .command("worker")
  .description("Run the scanner: takes queued scan requests, plus scheduled scans (SODA_SCAN_SCHEDULE, SODA_FULL_SCAN_SCHEDULE)")
  .option("--once", "Process at most one request, then exit")
  .option("--poll <seconds>", "Seconds between queue checks", "10")
  .action(async (o: { once?: boolean; poll: string }) => {
    const r = rt();
    const source = r.source(); // fails here, with what to set, if no tenant is configured
    const deps = { meta: r.meta, blobs: r.blobs, launcher: r.launcher, source, workDir: r.config.tempDir, logger: r.logger, memoryLimit: r.config.duckdbMemory };
    if (o.once) return void (await processNextRequest(deps));
    const stop = new AbortController();
    for (const sig of ["SIGINT", "SIGTERM"] as const)
      process.once(sig, () => {
        stop.abort();
        setTimeout(() => process.exit(0), 5_000).unref(); // mid-scan: nothing is published, the next scan picks it up
      });
    const depth = [...new Set(["structure", ...(process.env.SODA_SCAN_DEPTH || "structure,content").split(",").map((d) => d.trim())])] as ScanDepth[];
    const bad = depth.find((d) => !scanDepths.includes(d));
    if (bad) throw new SodaError("VALIDATION", `Unknown depth '${bad}' in SODA_SCAN_DEPTH`);
    const schedules: ScanSchedule[] = [];
    // Full first: if both are due, the full scan covers the incremental one.
    if (process.env.SODA_FULL_SCAN_SCHEDULE) schedules.push({ name: "full", cron: process.env.SODA_FULL_SCAN_SCHEDULE, depth, mode: "full" });
    if (process.env.SODA_SCAN_SCHEDULE) schedules.push({ name: "scheduled", cron: process.env.SODA_SCAN_SCHEDULE, depth, mode: "incremental" });
    await runWorker({ ...deps, schedules, timezone: process.env.SODA_SCAN_TIMEZONE || undefined, pollSeconds: Number(o.poll) || 10, signal: stop.signal });
  });

const snapshot = program.command("snapshot").description("List snapshots, or switch which one SODA shows");
snapshot
  .command("list")
  .description("Snapshots in this data folder, newest first")
  .option("--json", "JSON output")
  .action(async (o: { json?: boolean }) => {
    const r = rt();
    const rows = await listSnapshots(r.blobs, r.meta);
    if (o.json) return void process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    process.stdout.write(
      render({ items: rows.map((s) => ({ current: s.current ? "*" : "", scanId: s.scanId, created: s.createdAt.slice(0, 16).replace("T", " "), source: s.demo ? "DEMO DATA" : s.identity, depth: s.depth.join(","), sites: s.sites, items: s.items })) }) + "\n",
    );
  });
snapshot
  .command("use <scanId>")
  .description("Make an older snapshot current (e.g. after a mistaken scan). The API switches within a minute.")
  .option("--discard-newer", "Also delete newer snapshots and remove them from the trend history")
  .action(async (scanId: string, o: { discardNewer?: boolean }) => {
    const r = rt();
    const { discarded } = await useSnapshot({ blobs: r.blobs, meta: r.meta, workDir: r.config.tempDir, scanId, discardNewer: o.discardNewer });
    process.stdout.write(`Current snapshot is now ${scanId}.\n`);
    if (discarded.length) process.stdout.write(`Discarded: ${discarded.join(", ")}\n`);
    else if (!o.discardNewer) {
      const newer = (await listSnapshots(r.blobs, r.meta)).filter((x) => x.scanId > scanId);
      if (newer.length) process.stdout.write(`${newer.length} newer snapshot(s) kept; add --discard-newer to delete them and their trend rows.\n`);
    }
  });

program
  .command("serve")
  .description("Start the HTTP API (+ /mcp endpoint and the web UI if built)")
  .option("--port <n>", "Port (default: PORT, or 8080)")
  .action(async (o: { port?: string }) => {
    applyHome();
    const { runServer } = await import("@soda/api");
    await runServer(o.port ? { port: Number(o.port) } : {});
  });

program
  .command("mcp")
  .description("Run as an MCP server over stdio (for Claude Desktop / Claude Code). Read-only unless SODA_LOCAL_ROLE=admin")
  .action(async () => {
    applyHome();
    const { startMcpStdio } = await import("@soda/mcp");
    await startMcpStdio();
  });

program
  .command("ops")
  .description("List every operation (same list as /api/ops and the MCP tools)")
  .action(async () => {
    const ops = operations;
    out(render({ items: ops.map((op) => ({ command: `soda ${op.name.replace(".", " ")}`, role: op.role, kind: op.kind, summary: op.summary })) }));
  });

function out(s: string) {
  process.stdout.write(s.endsWith("\n") ? s : s + "\n");
}

addOperations();

program
  .parseAsync()
  .catch((e) => {
    const msg = e instanceof SodaError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
    process.stderr.write(`soda: ${redact(msg)}\n`);
    process.exitCode = 1;
  })
  .finally(() => runtime?.close()); // serve and mcp have their own runtime and close it themselves
