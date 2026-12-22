import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Glyph, Icon, type IconName } from "./Icon.tsx";

export interface WindowProps {
  title: string;
  icon?: IconName;
  active?: boolean;
  maximized?: boolean;
  floating?: boolean;
  /** Initial position for floating windows. */
  at?: { x: number; y: number };
  width?: number | string;
  height?: number | string;
  onClose?: () => void;
  onMinimize?: () => void;
  onToggleMax?: () => void;
  onHelp?: () => void;
  onFocus?: () => void;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  zIndex?: number;
}

/** A window with a draggable title bar (when floating) and the usual buttons. */
export function Window(p: WindowProps) {
  const [pos, setPos] = useState(p.at ?? { x: 80, y: 60 });
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      const maxX = window.innerWidth - 60;
      const maxY = window.innerHeight - 50;
      setPos({ x: Math.min(maxX, Math.max(-200, e.clientX - drag.current.dx)), y: Math.min(maxY, Math.max(0, e.clientY - drag.current.dy)) });
    };
    const up = () => (drag.current = null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  const style: CSSProperties = {
    ...(p.floating ? { left: pos.x, top: pos.y, width: p.width, height: p.height } : { width: p.width, height: p.height }),
    ...(p.zIndex ? { zIndex: p.zIndex } : {}),
    ...p.style,
  };
  const cls = ["win", p.active !== false && "active", p.floating && "floating", p.maximized && "maximized", p.className].filter(Boolean).join(" ");
  return (
    <div ref={ref} className={cls} style={style} onPointerDown={p.onFocus} role="dialog" aria-label={p.title}>
      <div
        className={`titlebar${p.floating ? " draggable" : ""}`}
        onPointerDown={(e) => {
          if (!p.floating || (e.target as HTMLElement).closest(".tbtn")) return;
          drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
        }}
        onDoubleClick={() => p.onToggleMax?.()}
      >
        {p.icon ? <Icon name={p.icon} /> : null}
        <span className="ttl">{p.title}</span>
        {p.onHelp ? (
          <button className="tbtn" onClick={p.onHelp} aria-label="Help">
            <Glyph kind="help" />
          </button>
        ) : null}
        {p.onMinimize ? (
          <button className="tbtn" onClick={p.onMinimize} aria-label="Minimize">
            <Glyph kind="min" />
          </button>
        ) : null}
        {p.onToggleMax ? (
          <button className="tbtn" onClick={p.onToggleMax} aria-label={p.maximized ? "Restore" : "Maximize"}>
            <Glyph kind={p.maximized ? "restore" : "max"} />
          </button>
        ) : null}
        {p.onClose ? (
          <button className="tbtn close" onClick={p.onClose} aria-label="Close">
            <Glyph kind="close" />
          </button>
        ) : null}
      </div>
      <div className="win-body">{p.children}</div>
    </div>
  );
}
