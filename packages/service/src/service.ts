import { z } from "zod";
import { SodaError, requireRole, type Caller } from "@soda/core";
import type { Operation, OpContext, ServiceDeps } from "./operation.ts";
import { overviewGet, reportsTrend, statusGet } from "./ops/overview.ts";
import { sitesGet, sitesGrowth, sitesList } from "./ops/sites.ts";
import { filesDuplicates, filesLargest, filesStale, itemsChildren, itemsGet, itemsSearch, reportsFileTypes } from "./ops/items.ts";
import { scansChanges, scansDiff } from "./ops/changes.ts";
import { accessBroken, accessEveryone, accessExternal, accessGroup, accessUser, accessWho, groupsSearch, peopleDeparted, peopleSearch, sharingLinks } from "./ops/access.ts";
import { auditList, scansDelete, scansGet, scansList, scansRequest, settingsGet, settingsUpdate, viewsDelete, viewsList, viewsSave } from "./ops/admin.ts";

export const operations: Operation[] = [
  statusGet,
  overviewGet,
  sitesList,
  sitesGet,
  sitesGrowth,
  itemsChildren,
  itemsGet,
  itemsSearch,
  filesLargest,
  filesStale,
  filesDuplicates,
  reportsFileTypes,
  reportsTrend,
  sharingLinks,
  accessWho,
  accessUser,
  accessGroup,
  accessExternal,
  accessBroken,
  accessEveryone,
  peopleSearch,
  groupsSearch,
  peopleDeparted,
  scansList,
  scansGet,
  scansDiff,
  scansChanges,
  scansRequest,
  scansDelete,
  settingsGet,
  settingsUpdate,
  auditList,
  viewsList,
  viewsSave,
  viewsDelete,
] as unknown as Operation[];

/**
 * The application core. Front doors call `invoke(name, rawInput, caller)`; validation,
 * authorization, snapshot loading and auditing happen here, identically for every transport.
 */
export class SodaService {
  private readonly byName = new Map<string, Operation>();

  constructor(readonly deps: ServiceDeps, ops: Operation[] = operations) {
    for (const o of ops) this.byName.set(o.name, o);
  }

  list(): Operation[] {
    return [...this.byName.values()];
  }

  get(name: string): Operation | undefined {
    return this.byName.get(name);
  }

  async invoke(name: string, rawInput: unknown, caller: Caller): Promise<unknown> {
    const op = this.byName.get(name);
    if (!op) throw SodaError.notFound(`Operation '${name}'`);
    requireRole(caller, op.role);
    const parsed = op.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new SodaError("VALIDATION", `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`, parsed.error.issues);
    }
    if (op.snapshot) await this.deps.snapshots.ensure();
    const ctx: OpContext = {
      ...this.deps,
      caller,
      sql: (sql, params) => this.deps.queries.all(sql, params),
    };
    const t0 = Date.now();
    try {
      const result = await op.run(ctx, parsed.data);
      if (op.kind === "write") await this.audit(caller, name, parsed.data, result);
      this.deps.logger.debug("op", { op: name, caller: caller.id, via: caller.via, ms: Date.now() - t0 });
      return result;
    } catch (e) {
      if (e instanceof SodaError) throw e;
      this.deps.logger.error("op failed", { op: name, err: e });
      throw new SodaError("INTERNAL", `${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Record an export (front doors call this when they stream a CSV/XLSX). */
  async auditExport(caller: Caller, name: string, input: unknown, rows: number): Promise<void> {
    await this.audit(caller, "export", { operation: name, input }, { rows });
  }

  private async audit(caller: Caller, action: string, input: unknown, result: unknown) {
    const event = {
      at: new Date().toISOString(),
      actor: caller.id,
      via: caller.via,
      action,
      target: typeof result === "object" && result && "scanId" in result ? String((result as { scanId: unknown }).scanId) : undefined,
      details: { input: input as Record<string, unknown> },
    };
    await this.deps.meta.appendAudit(event);
    await this.deps.blobs.appendAuditLine?.(JSON.stringify(event)).catch((e) => this.deps.logger.warn("audit archive append failed", { err: e }));
  }
}
