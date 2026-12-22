import type { z } from "zod";
import type { BlobStore, Caller, Logger, MetaStore, QueryStore, Role, ScanLauncher } from "@soda/core";
import type { ChangeLogs } from "./change-logs.ts";
import type { SnapshotManager } from "./snapshot-manager.ts";

export interface ServiceDeps {
  meta: MetaStore;
  blobs: BlobStore;
  queries: QueryStore;
  launcher: ScanLauncher;
  snapshots: SnapshotManager;
  changeLogs: ChangeLogs;
  logger: Logger;
}

export interface OpContext extends ServiceDeps {
  caller: Caller;
  /** Run a named query against the loaded snapshot. */
  sql<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
}

/**
 * One business operation. Every front door (HTTP, CLI, MCP) is generated from this list,
 * so a new report appears everywhere at once.
 */
export interface Operation<S extends z.ZodObject = z.ZodObject, O = unknown> {
  /** "<group>.<verb>" → CLI `soda <group> <verb>`, HTTP `/api/<group>/<verb>`, MCP tool `<group>_<verb>`. */
  name: string;
  summary: string;
  description?: string;
  role: Role;
  /** "read" ops are GET + safe to retry; "write" ops are POST and audited. */
  kind: "read" | "write";
  input: S;
  /** Needs a loaded snapshot (most read ops). */
  snapshot: boolean;
  /** Hint for table output: which fields of each row to show, in order. */
  columns?: string[];
  run(ctx: OpContext, input: z.output<S>): Promise<O>;
}

export function op<S extends z.ZodObject, O>(def: Operation<S, O>): Operation<S, O> {
  return def;
}
