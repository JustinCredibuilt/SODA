import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon.tsx";

function loadNum(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
}

/** Two panes with a draggable divider, like Explorer. The left width is remembered per `id`; double-click the divider to reset. */
export function SplitPane({ id, initial, min = 120, max = 700, left, right, minHeight }: { id: string; initial: number; min?: number; max?: number; left: ReactNode; right: ReactNode; minHeight?: number }) {
  const key = `soda.pane.${id}`;
  const [w, setW] = useState(() => loadNum(key, initial));
  const drag = useRef<{ x: number; w: number } | null>(null);
  const clamp = (n: number) => Math.round(Math.min(max, Math.max(min, n)));
  const save = (n: number) => {
    try {
      localStorage.setItem(key, String(n));
    } catch {
      /* storage unavailable */
    }
  };
  return (
    <div className="split" style={{ gap: 0, minHeight }}>
      <div style={{ width: w, flex: "none", display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>{left}</div>
      <div
        className="splitter"
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={w}
        tabIndex={0}
        title="Drag to resize · double-click to reset"
        onPointerDown={(e) => {
          e.preventDefault();
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, w };
        }}
        onPointerMove={(e) => drag.current && setW(clamp(drag.current.w + e.clientX - drag.current.x))}
        onPointerUp={() => {
          if (!drag.current) return;
          drag.current = null;
          save(w);
        }}
        onDoubleClick={() => {
          setW(initial);
          save(initial);
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 50 : 10;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            const n = clamp(w + (e.key === "ArrowRight" ? step : -step));
            setW(n);
            save(n);
          }
        }}
      />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, gap: 4 }}>{right}</div>
    </div>
  );
}

export interface ContextItem {
  label: string;
  icon?: IconName;
  bold?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  sep?: boolean;
}

/** Right-click menu at the pointer. Closes on click elsewhere, Escape, scroll or resize. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: ContextItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [hot, setHot] = useState(-1);
  useEffect(() => {
    // Keep it on screen.
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: Math.min(x, window.innerWidth - r.width - 4), y: Math.min(y, window.innerHeight - r.height - 30) });
    ref.current?.focus();
  }, [x, y]);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const close = () => onClose();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("resize", close);
    window.addEventListener("wheel", close, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("wheel", close);
    };
  }, [onClose]);
  const usable = items.map((it, i) => (!it.sep && !it.disabled ? i : -1)).filter((i) => i >= 0);
  return (
    <div
      ref={ref}
      className="menu context-menu"
      role="menu"
      tabIndex={-1}
      style={{ position: "fixed", left: pos.x, top: pos.y, zIndex: 80 }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const at = usable.indexOf(hot);
          setHot(usable[(at + (e.key === "ArrowDown" ? 1 : usable.length - 1)) % usable.length] ?? -1);
        } else if (e.key === "Enter" && hot >= 0) {
          onClose();
          items[hot]!.onClick?.();
        }
      }}
    >
      {items.map((it, i) =>
        it.sep ? (
          <hr key={`s${i}`} />
        ) : (
          <div
            key={it.label}
            role="menuitem"
            aria-disabled={it.disabled}
            className={`item${it.disabled ? " disabled" : ""}${hot === i ? " hot" : ""}`}
            onPointerEnter={() => setHot(it.disabled ? -1 : i)}
            onClick={() => {
              if (it.disabled) return;
              onClose();
              it.onClick?.();
            }}
          >
            <span className="chk" />
            {it.icon ? <Icon name={it.icon} /> : null}
            <span style={{ fontWeight: it.bold ? 700 : undefined }}>{it.label}</span>
          </div>
        ),
      )}
    </div>
  );
}

/** Text box with a drop-down of suggestions that update as you type (↑ ↓ to move, Enter to pick, Esc to close). */
export function Suggest<T>({
  value,
  onChange,
  items,
  itemKey,
  render,
  onPick,
  placeholder,
  loading,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  items: T[];
  itemKey: (x: T) => string | number;
  render: (x: T, q: string) => ReactNode;
  onPick: (x: T) => void;
  placeholder?: string;
  loading?: boolean;
  autoFocus?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [hot, setHot] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => setHot(0), [items]);
  useEffect(() => {
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", down);
    return () => window.removeEventListener("pointerdown", down);
  }, []);
  const show = open && value.trim().length > 0 && (items.length > 0 || !loading);
  const pick = (x: T) => {
    setOpen(false);
    onPick(x);
  };
  return (
    <div ref={box} style={{ position: "relative" }}>
      <input
        className="field"
        style={{ width: "100%" }}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={show}
        aria-autocomplete="list"
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setHot((h) => Math.min(items.length - 1, h + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setHot((h) => Math.max(0, h - 1));
          } else if (e.key === "Enter" && show && items[hot]) {
            e.preventDefault();
            pick(items[hot]!);
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {show ? (
        <div className="suggest" role="listbox">
          {items.length ? (
            items.map((x, i) => (
              <div key={itemKey(x)} role="option" aria-selected={i === hot} className={`opt${i === hot ? " hot" : ""}`} onPointerEnter={() => setHot(i)} onPointerDown={(e) => (e.preventDefault(), pick(x))}>
                {render(x, value.trim())}
              </div>
            ))
          ) : (
            <div className="opt dim">No matches</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Bold the part of `text` that matches `q` (case-insensitive). */
export function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <b>{text.slice(i, i + q.length)}</b>
      {text.slice(i + q.length)}
    </>
  );
}
