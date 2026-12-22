import { z } from "zod";
import { SodaError } from "@soda/core";

export type SortDir = "asc" | "desc";

/**
 * A sortable column: `expr` must never be NULL (wrap in coalesce) and return a number or string.
 * `expr` may depend on the direction (e.g. to keep folders first both ways). `dir` is the default.
 */
export interface SortSpec {
  expr: string | ((dir: SortDir) => string);
  dir: SortDir;
}
export interface ResolvedSort {
  expr: string;
  dir: SortDir;
}

/** Optional `dir` input for ops with a `sort` input. */
export const sortDir = () => z.enum(["asc", "desc"]).optional().describe("Sort direction (default depends on the sort)");

export const pageInput = {
  limit: z.coerce.number().int().min(1).max(1000).default(50).describe("Rows per page (max 1000)"),
  cursor: z.string().max(500).optional().describe("Cursor from the previous page's nextCursor"),
};

export function encodeCursor(values: unknown[]): string {
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

export function decodeCursor(cursor: string | undefined): unknown[] | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number" || typeof x === "string")) return v;
  } catch {
    /* fall through */
  }
  throw new SodaError("VALIDATION", "Invalid cursor");
}

/**
 * Keyset pagination over (sort expression, unique key). Returns SQL fragments + params.
 * Usage: `SELECT ..., <sortExpr> AS _sort, <key> AS _key FROM ... WHERE ... ${k.where} ORDER BY ${k.order} LIMIT $_limit`
 */
export function keyset(sort: ResolvedSort, keyExpr: string, cursor: string | undefined, limit: number) {
  const c = decodeCursor(cursor);
  const op = sort.dir === "desc" ? "<" : ">";
  return {
    where: c ? ` AND ((${sort.expr}), (${keyExpr})) ${op} ($_c0, $_c1)` : "",
    order: `${sort.expr} ${sort.dir.toUpperCase()}, ${keyExpr} ${sort.dir.toUpperCase()}`,
    select: `(${sort.expr}) AS _sort, (${keyExpr}) AS _key`,
    params: { _c0: c?.[0], _c1: c?.[1], _limit: limit + 1 } as Record<string, unknown>,
  };
}

/** Turn limit+1 rows into a page, stripping the internal _sort/_key columns. */
export function toPage<T extends Record<string, unknown>>(rows: T[], limit: number, total?: number) {
  const more = rows.length > limit;
  const items = (more ? rows.slice(0, limit) : rows).map(({ _sort, _key, ...rest }) => rest);
  const last = more ? rows[limit - 1]! : undefined;
  return {
    items,
    nextCursor: last ? encodeCursor([last._sort as number | string, last._key as number | string]) : null,
    ...(total !== undefined ? { total } : {}),
  };
}

/** Pick a sort spec from an allow-list, optionally overriding its direction. */
export function pickSort<K extends string>(sorts: Record<K, SortSpec>, key: K | undefined, fallback: K, dir?: SortDir): ResolvedSort {
  const s = sorts[key ?? fallback] ?? sorts[fallback];
  const d = dir ?? s.dir;
  return { expr: typeof s.expr === "function" ? s.expr(d) : s.expr, dir: d };
}
