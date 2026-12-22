import { keepPreviousData, useInfiniteQuery, useQuery, type QueryClient } from "@tanstack/react-query";
import { authFetch } from "./auth.ts";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const WRITES = new Set(["scans.request", "scans.delete", "settings.update", "views.save", "views.delete"]);
export type Params = Record<string, string | number | boolean | null | undefined | string[]>;

function query(params: Params): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    if (Array.isArray(v)) v.forEach((x) => q.append(k, x));
    else q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

let inflight = 0;
const busy = (d: number) => {
  inflight += d;
  document.body.classList.toggle("busy", inflight > 0);
};

/** Call a SODA operation: GET /api/<group>/<verb> for reads, POST for writes. */
export async function call<T>(op: string, params: Params = {}, body?: unknown): Promise<T> {
  const path = `/api/${op.replace(".", "/")}`;
  const write = WRITES.has(op);
  busy(1);
  try {
    const r = await authFetch(write ? path : path + query(params), {
      method: write ? "POST" : "GET",
      headers: { Accept: "application/json", ...(write ? { "Content-Type": "application/json" } : {}) },
      body: write ? JSON.stringify(body ?? params) : undefined,
    });
    const data = (await r.json().catch(() => ({}))) as { error?: { code: string; message: string } };
    if (!r.ok) throw new ApiError(data.error?.message ?? `HTTP ${r.status}`, data.error?.code ?? "HTTP", r.status);
    return data as T;
  } finally {
    busy(-1);
  }
}

export async function me(): Promise<{ id: string; name: string; roles: string[] }> {
  const r = await authFetch("/api/me", { headers: { Accept: "application/json" } });
  const data = (await r.json().catch(() => ({}))) as { error?: { code: string; message: string } };
  if (!r.ok) throw new ApiError(data.error?.message ?? `HTTP ${r.status}`, data.error?.code ?? "HTTP", r.status);
  return data as never;
}

/** Download a CSV export of every page of a read operation. */
export async function exportCsv(op: string, params: Params): Promise<void> {
  busy(1);
  try {
    const r = await authFetch(`/api/${op.replace(".", "/")}${query({ ...params, cursor: undefined, limit: undefined, format: "csv" })}`);
    if (!r.ok) {
      const data = (await r.json().catch(() => ({}))) as { error?: { message: string } };
      throw new Error(data.error?.message ?? `Export failed (HTTP ${r.status})`);
    }
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `soda-${op.replace(".", "-")}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } finally {
    busy(-1);
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  total?: number;
}

export function useOp<T>(op: string, params: Params = {}, opts: { enabled?: boolean; refetchInterval?: number | false; keepPrevious?: boolean } = {}) {
  return useQuery({ queryKey: [op, params], queryFn: () => call<T>(op, params), enabled: opts.enabled, refetchInterval: opts.refetchInterval, placeholderData: opts.keepPrevious ? keepPreviousData : undefined });
}

/** Paged list with keyset cursors; `rows` flattens the pages. */
export function usePaged<T>(op: string, params: Params = {}, opts: { limit?: number; enabled?: boolean } = {}) {
  const limit = opts.limit ?? 200;
  const q = useInfiniteQuery({
    queryKey: [op, params, "paged"],
    queryFn: ({ pageParam }) => call<Page<T> & Record<string, unknown>>(op, { ...params, limit, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: opts.enabled,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const first = q.data?.pages[0];
  return { ...q, rows, first, total: first?.total };
}

export function invalidateAll(qc: QueryClient) {
  void qc.invalidateQueries();
}
