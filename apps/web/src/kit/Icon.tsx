import { memo } from "react";
import { ICONS, PALETTE, type IconName } from "./icon-data.ts";

export type { IconName };

/** Pre-compute one SVG path per colour for each icon (runs once at module load). */
const PATHS: Record<string, { fill: string; d: string }[]> = {};
for (const [name, rows] of Object.entries(ICONS)) {
  const byColour = new Map<string, string[]>();
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const ch = row[x]!;
      let run = 1;
      while (x + run < row.length && row[x + run] === ch) run++;
      const fill = PALETTE[ch];
      if (fill) {
        const segs = byColour.get(fill) ?? [];
        segs.push(`M${x} ${y}h${run}v1h-${run}z`);
        byColour.set(fill, segs);
      }
      x += run;
    }
  });
  PATHS[name] = [...byColour].map(([fill, segs]) => ({ fill, d: segs.join("") }));
}

export const Icon = memo(function Icon({ name, size = 16, title }: { name: IconName; size?: 16 | 32 | 48; title?: string }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>
      {title ? <title>{title}</title> : null}
      {PATHS[name]!.map((p) => (
        <path key={p.fill} fill={p.fill} d={p.d} />
      ))}
    </svg>
  );
});

/** Data URL of an icon, for the favicon. */
export function iconDataUrl(name: IconName): string {
  const body = PATHS[name]!.map((p) => `<path fill='${p.fill}' d='${p.d}'/>`).join("");
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' shape-rendering='crispEdges'>${body}</svg>`)}`;
}

/** Tiny glyphs for title-bar buttons. */
export function Glyph({ kind }: { kind: "close" | "min" | "max" | "restore" | "help" }) {
  const d = {
    close: "M0 0h2v1h1v1h2V1h1V0h2v1H7v1H6v1H5v1h1v1h1v1h1v1H6V6H5V5H3v1H2v1H0V6h1V5h1V4h1V3H2V2H1V1H0z",
    min: "M1 6h6v2H1z",
    max: "M0 0h9v2H0zM0 2h1v6H0zM8 2h1v6H8zM0 7h9v1H0z",
    restore: "M2 0h7v2H2zM8 2h1v4H8zM7 5h1v1H7zM0 3h7v2H0zM0 5h1v4H0zM6 5h1v4H6zM0 8h7v1H0z",
    help: "M2 0h4v1H2zM1 1h2v1H1zM5 1h2v2H5zM4 3h2v1H4zM3 4h2v2H3zM3 7h2v2H3z",
  }[kind];
  const w = kind === "close" ? 8 : 9;
  return (
    <svg width={w} height={kind === "close" ? 7 : 9} viewBox={`0 0 ${w} ${kind === "close" ? 7 : 9}`} shapeRendering="crispEdges" aria-hidden>
      <path d={d} fill="#000" />
    </svg>
  );
}
