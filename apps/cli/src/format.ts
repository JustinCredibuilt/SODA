const PCT_COLS = /(^pct_|_pct$)/; // values are already 0–100
const BYTE_COLS = /(^size$|bytes$|^storage_|^quota|_bytes_|^onedrive_bytes$)/;

export function humanBytes(n: number): string {
  if (!Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  let v = Math.abs(n);
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  const s = v >= 100 || i === 0 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${n < 0 ? "-" : ""}${s} ${units[i]}`;
}

export function cell(key: string, v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "✓" : "";
  if (typeof v === "number") {
    if (PCT_COLS.test(key)) return `${v.toLocaleString("en-CA", { maximumFractionDigits: 1 })}%`; // before bytes: pct_bytes is a percentage
    if (BYTE_COLS.test(key)) return humanBytes(v);
    return Number.isInteger(v) ? v.toLocaleString("en-CA") : v.toLocaleString("en-CA", { maximumFractionDigits: 1 });
  }
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10);
  if (Array.isArray(v)) return v.join(",");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const RIGHT = (v: unknown) => typeof v === "number";

/** Compact, aligned table for terminal output. */
export function table(rows: Record<string, unknown>[], columns?: string[], maxWidth = 48): string {
  if (rows.length === 0) return "(no rows)";
  const cols = columns?.length ? columns.filter((c) => rows.some((r) => c in r)) : Object.keys(rows[0]!);
  const text = rows.map((r) => cols.map((c) => truncate(cell(c, r[c]), maxWidth)));
  const widths = cols.map((c, i) => Math.max(c.length, ...text.map((t) => t[i]!.length)));
  const line = (vals: string[], raw?: Record<string, unknown>) =>
    vals.map((v, i) => (raw && RIGHT(raw[cols[i]!]) ? v.padStart(widths[i]!) : v.padEnd(widths[i]!))).join("  ").trimEnd();
  return [line(cols), line(widths.map((w) => "─".repeat(w))), ...text.map((t, i) => line(t, rows[i]))].join("\n");
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function csv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns?.length ? columns : Object.keys(rows[0] ?? {});
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

/** Render a non-list result: scalars as "key  value", nested lists as tables. */
export function render(result: unknown, columns?: string[]): string {
  if (result === null || typeof result !== "object") return String(result);
  const o = result as Record<string, unknown>;
  if (Array.isArray(o.items)) {
    const head = Object.entries(o).filter(([k, v]) => k !== "items" && k !== "nextCursor" && (typeof v !== "object" || v === null));
    const extra = head.length ? head.map(([k, v]) => `${k}: ${cell(k, v)}`).join("   ") + "\n" : "";
    const more = o.nextCursor ? `\n… more rows: --cursor ${o.nextCursor}` : "";
    const nested = Object.entries(o)
      .filter(([k, v]) => k !== "items" && v && typeof v === "object")
      .map(([k, v]) => `${k}:\n${render(v)}`)
      .join("\n\n");
    return (nested ? nested + "\n\n" : "") + extra + table(o.items as Record<string, unknown>[], columns) + more;
  }
  const scalars = Object.entries(o).filter(([, v]) => v === null || typeof v !== "object");
  const objects = Object.entries(o).filter(([, v]) => v !== null && typeof v === "object");
  const w = Math.max(0, ...scalars.map(([k]) => k.length));
  const parts: string[] = [];
  if (scalars.length) parts.push(scalars.map(([k, v]) => `${k.padEnd(w)}  ${cell(k, v)}`).join("\n"));
  for (const [k, v] of objects) {
    if (Array.isArray(v)) parts.push(`${k}:\n${v.length && typeof v[0] === "object" ? table(v as Record<string, unknown>[]) : v.join(", ") || "(none)"}`);
    else parts.push(`${k}:\n${indent(render(v))}`);
  }
  return parts.join("\n\n");
}

function indent(s: string) {
  return s
    .split("\n")
    .map((l) => "  " + l)
    .join("\n");
}
