import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Icon, type IconName } from "./Icon.tsx";

export type SortDir = "asc" | "desc";

export interface Column<T> {
  key: string;
  label: string;
  width?: number;
  num?: boolean;
  /** Takes up remaining width. */
  fill?: boolean;
  /** Server sort key. Clicking the header asks the server to sort, so the order covers every row, not just loaded ones. */
  sort?: string;
  /** Value for sorting in the browser (columns without a server sort). Defaults to row[key]. */
  sortValue?: (row: T) => string | number | boolean | null | undefined;
  noSort?: boolean;
  render?: (row: T) => ReactNode;
  title?: string;
}

export interface GridProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string | number;
  /** Remembers column widths in this browser under this name. */
  id?: string;
  icon?: (row: T) => IconName | null;
  selected?: string | number | null;
  onSelect?: (row: T) => void;
  onOpen?: (row: T) => void;
  /** Current server sort key and direction. */
  sort?: string;
  dir?: SortDir;
  onSort?: (key: string, dir: SortDir) => void;
  hasMore?: boolean;
  loadMore?: () => void;
  loading?: boolean;
  empty?: ReactNode;
  /** Highlight the whole row instead of just the first cell. */
  fullRowSelect?: boolean;
  /** Right-click on a row (the row is selected first). */
  onContextMenu?: (row: T, at: { x: number; y: number }) => void;
  /** Delete key on the selected row. */
  onDeleteKey?: (row: T) => void;
}

const ROW = 18;
const MIN_W = 28;

function loadWidths(id: string | undefined): Record<string, number> {
  if (!id) return {};
  try {
    return JSON.parse(localStorage.getItem(`soda.cols.${id}`) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}
function saveWidths(id: string | undefined, w: Record<string, number>) {
  if (!id) return;
  try {
    localStorage.setItem(`soda.cols.${id}`, JSON.stringify(w));
  } catch {
    /* storage unavailable */
  }
}

function loadOrder(id: string | undefined): string[] {
  if (!id) return [];
  try {
    return JSON.parse(localStorage.getItem(`soda.cols.${id}.order`) ?? "[]") as string[];
  } catch {
    return [];
  }
}
function saveOrder(id: string | undefined, order: string[]) {
  if (!id) return;
  try {
    localStorage.setItem(`soda.cols.${id}.order`, JSON.stringify(order));
  } catch {
    /* storage unavailable */
  }
}

function compare(a: unknown, b: unknown): number {
  const an = a === null || a === undefined || a === "";
  const bn = b === null || b === undefined || b === "";
  if (an || bn) return an && bn ? 0 : an ? 1 : -1; // blanks last
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** Virtualized list view: sortable and resizable column headers, keyboard navigation, infinite scrolling. */
export function Grid<T>(p: GridProps<T>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<Record<string, number>>(() => loadWidths(p.id));
  const [local, setLocal] = useState<{ key: string; dir: SortDir } | null>(null);
  const drag = useRef<{ key: string; x: number; w: number } | null>(null);
  /** Set when a resize or move drag ends, so the click that follows doesn't also sort. */
  const justResized = useRef(false);
  const headRef = useRef<HTMLDivElement>(null);
  const [order, setOrder] = useState<string[]>(() => loadOrder(p.id));
  /** Column being moved: its key, where the pointer started, and the drop position once it's really a drag. */
  const [moving, setMoving] = useState<{ key: string; x0: number; to: number | null; lineX: number } | null>(null);

  // Saved order first (skipping columns that no longer exist), then any new columns in their natural place.
  const columns = useMemo(() => {
    if (!order.length) return p.columns;
    const rank = new Map(order.map((k, i) => [k, i]));
    return [...p.columns].map((c, i) => ({ c, i })).sort((a, b) => (rank.get(a.c.key) ?? 1000 + a.i) - (rank.get(b.c.key) ?? 1000 + b.i)).map((x) => x.c);
  }, [p.columns, order]);
  const firstKey = p.columns[0]?.key;

  useEffect(() => {
    if (!moving) return;
    const target = (x: number) => {
      const cells = [...(headRef.current?.querySelectorAll<HTMLElement>(".hc") ?? [])];
      const left = headRef.current?.getBoundingClientRect().left ?? 0;
      let to = cells.length;
      for (let i = 0; i < cells.length; i++) {
        const r = cells[i]!.getBoundingClientRect();
        if (x < r.left + r.width / 2) {
          to = i;
          break;
        }
      }
      const edge = to < cells.length ? cells[to]!.getBoundingClientRect().left : cells[cells.length - 1]!.getBoundingClientRect().right;
      return { to, lineX: edge - left };
    };
    const move = (e: PointerEvent) => {
      if (moving.to === null && Math.abs(e.clientX - moving.x0) < 6) return;
      const t = target(e.clientX);
      setMoving((m) => (m && (m.to !== t.to || m.lineX !== t.lineX) ? { ...m, ...t } : m));
    };
    const up = () => {
      if (moving.to !== null) {
        const keys = columns.map((c) => c.key);
        const from = keys.indexOf(moving.key);
        const next = [...keys];
        next.splice(from, 1);
        next.splice(moving.to > from ? moving.to - 1 : moving.to, 0, moving.key);
        setOrder(next);
        saveOrder(p.id, next);
        justResized.current = true;
        setTimeout(() => (justResized.current = false), 0);
      }
      setMoving(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [moving, columns, p.id]);

  // A server sort replaces any browser sort.
  useEffect(() => setLocal(null), [p.sort, p.dir]);

  const rows = useMemo(() => {
    if (!local) return p.rows;
    const col = p.columns.find((c) => c.key === local.key);
    if (!col) return p.rows;
    const val = col.sortValue ?? ((r: T) => (r as Record<string, unknown>)[col.key] as string | number | null);
    const sign = local.dir === "asc" ? 1 : -1;
    return [...p.rows].sort((a, b) => sign * compare(val(a), val(b)));
  }, [p.rows, p.columns, local]);

  const v = useVirtualizer({
    count: rows.length + (p.hasMore ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 24,
  });
  const items = v.getVirtualItems();
  const last = items[items.length - 1];

  useEffect(() => {
    if (last && p.hasMore && !p.loading && last.index >= rows.length - 1) p.loadMore?.();
  }, [last, p.hasMore, p.loading, rows.length, p.loadMore]);

  const selIndex = p.selected == null ? -1 : rows.findIndex((r) => p.rowKey(r) === p.selected);
  const onKey = (e: React.KeyboardEvent) => {
    if (!rows.length) return;
    let i = selIndex;
    if (e.key === "ArrowDown") i = Math.min(rows.length - 1, i + 1);
    else if (e.key === "ArrowUp") i = Math.max(0, i - 1);
    else if (e.key === "PageDown") i = Math.min(rows.length - 1, i + 20);
    else if (e.key === "PageUp") i = Math.max(0, i - 20);
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = rows.length - 1;
    else if (e.key === "Enter" && selIndex >= 0) {
      p.onOpen?.(rows[selIndex]!);
      return;
    } else if (e.key === "Delete" && selIndex >= 0) {
      p.onDeleteKey?.(rows[selIndex]!);
      return;
    } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && selIndex >= 0 && p.onContextMenu) {
      e.preventDefault();
      const el = scrollRef.current?.querySelector<HTMLElement>(".grid-row.sel");
      const r = el?.getBoundingClientRect();
      p.onContextMenu(rows[selIndex]!, { x: (r?.left ?? 100) + 30, y: (r?.bottom ?? 100) - 2 });
      return;
    } else return;
    e.preventDefault();
    p.onSelect?.(rows[i]!);
    v.scrollToIndex(i, { align: "auto" });
  };

  // ---- sorting ----
  const sortState = (c: Column<T>): { on: boolean; dir: SortDir } => {
    if (local) return { on: local.key === c.key, dir: local.dir };
    if (c.sort && c.sort === p.sort) return { on: true, dir: p.dir ?? (c.num ? "desc" : "asc") };
    return { on: false, dir: "asc" };
  };
  /** Server sort when the column has one; otherwise sort in the browser, but only once every row is loaded. */
  const canSort = (c: Column<T>) => !c.noSort && c.label !== "" && ((!!c.sort && !!p.onSort) || !p.hasMore);
  const clickHeader = (c: Column<T>) => {
    if (justResized.current) {
      justResized.current = false;
      return;
    }
    if (!canSort(c)) return;
    const st = sortState(c);
    const dir: SortDir = st.on ? (st.dir === "asc" ? "desc" : "asc") : c.num ? "desc" : "asc";
    if (c.sort && p.onSort) {
      setLocal(null);
      p.onSort(c.sort, dir);
    } else setLocal({ key: c.key, dir });
  };

  // ---- resizing ----
  const widthOf = (c: Column<T>) => (c.fill ? undefined : (widths[c.key] ?? c.width ?? 100));
  const startResize = (e: React.PointerEvent, c: Column<T>) => {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { key: c.key, x: e.clientX, w: widthOf(c) ?? 100 };
  };
  const moveResize = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const w = Math.max(MIN_W, Math.round(d.w + e.clientX - d.x));
    setWidths((old) => (old[d.key] === w ? old : { ...old, [d.key]: w }));
  };
  const endResize = () => {
    if (!drag.current) return;
    drag.current = null;
    justResized.current = true;
    setTimeout(() => (justResized.current = false), 0);
    setWidths((w) => {
      saveWidths(p.id, w);
      return w;
    });
  };
  /** Double-click a column edge: fit the widest visible cell. */
  const autoFit = (c: Column<T>) => {
    const cells = scrollRef.current?.querySelectorAll<HTMLElement>(`[data-col="${CSS.escape(c.key)}"]`) ?? [];
    let w = MIN_W;
    cells.forEach((el) => {
      const inner = el.firstElementChild as HTMLElement | null;
      w = Math.max(w, el.scrollWidth, (inner?.scrollWidth ?? 0) + (c.key === firstKey ? 32 : 12));
    });
    const next = { ...widths, [c.key]: Math.min(900, w + 4) };
    setWidths(next);
    saveWidths(p.id, next);
  };

  const minWidth = columns.reduce<number>((a, c) => a + (widthOf(c) ?? 200), 0);

  return (
    <div className="grid">
      <div className="grid-scroll" ref={scrollRef} tabIndex={0} onKeyDown={onKey} role="grid" aria-rowcount={rows.length}>
        <div className="grid-head" style={{ minWidth }} role="row" ref={headRef}>
          {moving?.to != null ? <div className="col-drop" style={{ left: moving.lineX - 1 }} /> : null}
          {columns.map((c) => {
            const st = sortState(c);
            const sortable = canSort(c);
            return (
              <div
                key={c.key}
                role="columnheader"
                className={["hc", c.num && "num", c.fill && "fill", sortable && "sortable", moving?.key === c.key && moving.to !== null && "moving"].filter(Boolean).join(" ")}
                onPointerDown={(e) => {
                  if (e.button === 0 && !(e.target as HTMLElement).classList.contains("resizer")) setMoving({ key: c.key, x0: e.clientX, to: null, lineX: 0 });
                }}
                style={{ width: widthOf(c) }}
                title={c.title ?? (sortable ? `Sort by ${c.label} · drag to move` : c.label && p.hasMore ? "Scroll to the end to sort by this column" : undefined)}
                onClick={() => clickHeader(c)}
                aria-sort={st.on ? (st.dir === "asc" ? "ascending" : "descending") : undefined}
              >
                <span className="hl">{c.label}</span>
                {st.on ? <SortArrow dir={st.dir} /> : null}
                {!c.fill ? (
                  <span
                    className="resizer"
                    onPointerDown={(e) => startResize(e, c)}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      autoFit(c);
                    }}
                    title="Drag to resize · double-click to fit"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
        <div style={{ height: v.getTotalSize(), position: "relative", minWidth }}>
          {items.map((vi) => {
            const row = rows[vi.index];
            if (!row)
              return (
                <div key="more" className="grid-row" style={{ top: vi.start }}>
                  <div className="c dim">Loading more…</div>
                </div>
              );
            const key = p.rowKey(row);
            const sel = key === p.selected;
            const ic = p.icon?.(row);
            return (
              <div
                key={key}
                role="row"
                aria-selected={sel}
                className={`grid-row${sel ? " sel" : ""}${p.fullRowSelect ? " full" : ""}${p.onOpen ? " clickable" : ""}`}
                style={{ top: vi.start }}
                onClick={() => p.onSelect?.(row)}
                onDoubleClick={() => p.onOpen?.(row)}
                onContextMenu={
                  p.onContextMenu
                    ? (e) => {
                        e.preventDefault();
                        p.onSelect?.(row);
                        p.onContextMenu!(row, { x: e.clientX, y: e.clientY });
                      }
                    : undefined
                }
              >
                {columns.map((c) => {
                  const content = c.render ? c.render(row) : fmtCell((row as Record<string, unknown>)[c.key]);
                  const first = c.key === firstKey; // the name column keeps its icon and selection mark wherever it's moved
                  return (
                    <div key={c.key} data-col={c.key} role="gridcell" className={["c", c.num && "num", c.fill && "fill", first && "first"].filter(Boolean).join(" ")} style={{ width: widthOf(c) }}>
                      {first && ic ? <Icon name={ic} /> : null}
                      {first ? <span className="txt">{content}</span> : content}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        {!rows.length && !p.loading ? <div className="grid-empty">{p.empty ?? "There are no items to show in this view."}</div> : null}
        {!rows.length && p.loading ? <div className="grid-empty">Loading…</div> : null}
      </div>
    </div>
  );
}

/** Small pixel triangle, like a 90s list-view sort mark. */
function SortArrow({ dir }: { dir: SortDir }) {
  return (
    <svg width="7" height="4" viewBox="0 0 7 4" shapeRendering="crispEdges" aria-hidden style={{ flex: "none" }}>
      <path d={dir === "asc" ? "M3 0h1v1h1v1h1v1h1v1H0V3h1V2h1V1h1z" : "M0 0h7v1H6v1H5v1H4v1H3V3H2V2H1V1H0z"} fill="#000" />
    </svg>
  );
}

function fmtCell(v: unknown): ReactNode {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return v.toLocaleString("en-CA");
  if (typeof v === "boolean") return v ? "Yes" : "";
  return String(v);
}
