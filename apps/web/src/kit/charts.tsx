import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";

/** Charts drawn like a mid-90s spreadsheet's: white sunken plot, dotted gridlines, square marks, yellow tooltips. */

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const o = new ResizeObserver(() => setW(Math.floor(el.clientWidth)));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return [ref, w];
}

/** Round axis steps covering lo…hi. */
export function ticks(lo: number, hi: number, about = 4): number[] {
  const span = hi - lo || Math.abs(hi) || 1;
  const raw = span / about;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const first = Math.floor(lo / step);
  const last = Math.max(first + 1, Math.ceil(hi / step));
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

function Tip({ x, y, w, children }: { x: number; y: number; w: number; children: ReactNode }) {
  // Flip to the left of the pointer past the middle, so it never leaves the plot.
  return (
    <div className="chart-tip" style={{ top: y, ...(x > w / 2 ? { right: w - x + 10 } : { left: x + 10 }) }}>
      {children}
    </div>
  );
}

export interface TrendPoint {
  key: string;
  at: string;
  value: number;
  /** Tooltip lines. */
  tip: string[];
  onClick?: () => void;
}

const DAY = 86_400_000;

/** One measure over time. The axis starts near the lowest value (it's a line, so length carries no meaning) and is labelled. */
export function TrendChart({ points, format, height = 150, label }: { points: TrendPoint[]; format: (n: number) => string; height?: number; label: string }) {
  const [ref, w] = useWidth();
  const [hot, setHot] = useState<number | null>(null);
  const vals = points.map((p) => p.value);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  // Never zoom in on noise: the axis covers at least 2% of the value.
  const pad = Math.max(0, (hi * 0.02 - (hi - lo)) / 2);
  const ys = ticks(Math.max(0, lo - pad), hi + pad);
  const y0 = ys[0]!;
  const y1 = ys[ys.length - 1]!;
  const texts = ys.map(format);
  const left = 14 + Math.max(...texts.map((t) => t.length)) * 6.5;
  const right = 14;
  const top = 8;
  const bottom = 20;
  const t = points.map((p) => new Date(p.at).getTime());
  const t0 = t[0] ?? 0;
  const span = (t[t.length - 1] ?? 0) - t0;
  // Scans minutes apart would sit on top of each other on a time axis; space those evenly.
  const even = span < DAY;
  const X = (i: number) => left + (w - left - right) * (even ? i / Math.max(1, points.length - 1) : (t[i]! - t0) / span);
  const Y = (v: number) => top + (height - top - bottom) * (1 - (v - y0) / (y1 - y0));
  const day = (i: number) => new Date(points[i]!.at).toLocaleDateString("en-CA", { day: "2-digit", month: "short" });
  const time = (i: number) => new Date(points[i]!.at).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });
  const xText = even ? time : day;
  const labels: number[] = [];
  for (let i = 0; i < points.length; i++) if (!labels.length || X(i) - X(labels[labels.length - 1]!) > 52) labels.push(i);
  const move = (e: RPointerEvent) => {
    const x = e.clientX - ref.current!.getBoundingClientRect().left;
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(X(i) - x) < Math.abs(X(best) - x)) best = i;
    setHot(best);
  };
  const h = hot === null ? undefined : points[hot];
  return (
    <div className="chart" ref={ref} style={{ height }} onPointerMove={move} onPointerLeave={() => setHot(null)} onClick={() => h?.onClick?.()}>
      {w > 0 ? (
        <svg width={w} height={height} role="img" aria-label={`${label}: ${points.map((p) => `${day(points.indexOf(p))} ${format(p.value)}`).join(", ")}`}>
          {ys.map((v, i) => (
            <g key={v}>
              <line x1={left} x2={w - right} y1={Math.round(Y(v)) + 0.5} y2={Math.round(Y(v)) + 0.5} className={i ? "grid-line" : "axis"} />
              <text x={left - 5} y={Y(v) + 4} textAnchor="end">
                {texts[i]}
              </text>
            </g>
          ))}
          {labels.map((i) => (
            <text key={i} x={X(i)} y={height - 5} textAnchor={X(i) > w - right - 16 ? "end" : "middle"}>
              {xText(i)}
            </text>
          ))}
          {h ? <line x1={X(hot!)} x2={X(hot!)} y1={top} y2={height - bottom} className="cross" /> : null}
          <polyline points={points.map((p, i) => `${X(i)},${Y(p.value)}`).join(" ")} className="trend" />
          {points.length <= 40 || h
            ? points.map((p, i) => (points.length <= 40 || i === hot ? <rect key={p.key} x={Math.round(X(i)) - (i === hot ? 4 : 3)} y={Math.round(Y(p.value)) - (i === hot ? 4 : 3)} width={i === hot ? 8 : 6} height={i === hot ? 8 : 6} className="dot" /> : null))
            : null}
        </svg>
      ) : null}
      {h ? (
        <Tip x={X(hot!)} y={top} w={w}>
          {h.tip.map((l, i) => (i ? <div key={l}>{l}</div> : <b key={l}>{l}</b>))}
        </Tip>
      ) : null}
    </div>
  );
}

export interface ColumnDatum {
  key: string;
  label: string;
  value: number;
  /** Printed above the column. */
  text: string;
  tip: string[];
  onClick?: () => void;
}

/** Vertical columns for ordered buckets. Each column's whole slot is the click and hover target. */
export function ColumnChart({ data, height = 150, label }: { data: ColumnDatum[]; height?: number; label: string }) {
  const [ref, w] = useWidth();
  const [hot, setHot] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.value));
  const top = 20;
  const bottom = 20;
  const slot = (w - 8) / Math.max(1, data.length);
  const bar = Math.min(44, Math.max(6, slot - 10));
  const h = hot === null ? undefined : data[hot];
  return (
    <div className="chart" ref={ref} style={{ height }} onPointerLeave={() => setHot(null)}>
      {w > 0 ? (
        <svg width={w} height={height} role="group" aria-label={label}>
          <line x1={4} x2={w - 4} y1={height - bottom + 0.5} y2={height - bottom + 0.5} className="axis" />
          {data.map((d, i) => {
            const bh = d.value > 0 ? Math.max(2, Math.round(((height - top - bottom) * d.value) / max)) : 0;
            const cx = 4 + slot * (i + 0.5);
            return (
              <g
                key={d.key}
                className={`col${d.onClick ? " link" : ""}${i === hot ? " hot" : ""}`}
                role={d.onClick ? "link" : undefined}
                tabIndex={d.onClick ? 0 : undefined}
                aria-label={d.tip.join(", ")}
                onClick={d.onClick}
                onKeyDown={(e) => e.key === "Enter" && d.onClick?.()}
                onPointerEnter={() => setHot(i)}
                onFocus={() => setHot(i)}
                onBlur={() => setHot(null)}
              >
                <rect x={4 + slot * i} y={0} width={slot} height={height} className="hit" />
                <rect x={Math.round(cx - bar / 2)} y={height - bottom - bh} width={Math.round(bar)} height={bh} className="mark" />
                <text x={cx} y={height - bottom - bh - 5} textAnchor="middle">
                  {d.text}
                </text>
                <text x={cx} y={height - 5} textAnchor="middle" className="cat">
                  {d.label}
                </text>
              </g>
            );
          })}
        </svg>
      ) : null}
      {h ? (
        <Tip x={4 + slot * (hot! + 0.5)} y={4} w={w}>
          {h.tip.map((l, i) => (i ? <div key={l}>{l}</div> : <b key={l}>{l}</b>))}
        </Tip>
      ) : null}
    </div>
  );
}

/** Growth to the right of the centre line, shrinkage to the left. Values are signed, so direction never relies on colour. */
export function ChangeBars({ rows }: { rows: { key: string | number; label: ReactNode; value: number; text: string; title?: string; onClick?: () => void }[] }) {
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.value)));
  return (
    <div className="bars change-bars">
      {rows.map((r) => {
        const width = `calc(${(50 * Math.abs(r.value)) / max}% - 2px)`;
        return (
          <span key={r.key} className={r.onClick ? "row-link" : "row"} onClick={r.onClick} title={r.title}>
            <span className="lbl" role={r.onClick ? "link" : undefined} tabIndex={r.onClick ? 0 : undefined} onKeyDown={(e) => e.key === "Enter" && r.onClick?.()}>
              {r.label}
            </span>
            <span className="bar">
              {r.value ? <div className={r.value > 0 ? "up" : "down"} style={{ width }} /> : null}
              <i />
            </span>
            <span className="val">{r.text}</span>
          </span>
        );
      })}
    </div>
  );
}
