import { useEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { Icon, type IconName } from "./Icon.tsx";
import { Window } from "./Window.tsx";

export function Button({ icon, primary, small, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: IconName; primary?: boolean; small?: boolean }) {
  return (
    <button type="button" className={["btn", primary && "default", small && "small", className].filter(Boolean).join(" ")} {...rest}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        {icon ? <Icon name={icon} /> : null}
        {children}
      </span>
    </button>
  );
}

/** Flat toolbar button that raises on hover. */
export function Tool({ icon, label, on, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label?: string; on?: boolean }) {
  return (
    <button type="button" className={`tool${on ? " on" : ""}`} title={rest.title ?? label} {...rest}>
      <Icon name={icon} />
      {label ? <span>{label}</span> : null}
    </button>
  );
}

export function TextField(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input className="field" spellCheck={false} {...props} />;
}

export function Select({ options, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string; label: string }[] }) {
  return (
    <span className="select" style={rest.style}>
      <select {...rest} style={undefined}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </span>
  );
}

export function Check({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: ReactNode }) {
  return (
    <label className="chk-row">
      <input type="checkbox" {...rest} />
      <span className="lbl">{label}</span>
    </label>
  );
}

export function Radio({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: ReactNode }) {
  return (
    <label className="chk-row">
      <input type="radio" {...rest} />
      <span className="lbl">{label}</span>
    </label>
  );
}

export function GroupBox({ label, children, style, className }: { label: ReactNode; children: ReactNode; style?: React.CSSProperties; className?: string }) {
  return (
    <fieldset className={`group ${className ?? ""}`} style={style}>
      <legend>{label}</legend>
      {children}
    </fieldset>
  );
}

export function Progress({ value }: { value: number }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

export interface TabDef {
  id: string;
  label: string;
  icon?: IconName;
}
export function Tabs({ tabs, value, onChange, children, bodyStyle }: { tabs: TabDef[]; value: string; onChange: (id: string) => void; children: ReactNode; bodyStyle?: React.CSSProperties }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === value}
            className={`tab${t.id === value ? " on" : ""}`}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => {
              const i = tabs.findIndex((x) => x.id === value);
              if (e.key === "ArrowRight") onChange(tabs[(i + 1) % tabs.length]!.id);
              if (e.key === "ArrowLeft") onChange(tabs[(i - 1 + tabs.length) % tabs.length]!.id);
            }}
          >
            {t.icon ? <Icon name={t.icon} /> : null}
            {t.label}
          </button>
        ))}
      </div>
      <div className="tab-body" role="tabpanel" style={bodyStyle}>
        {children}
      </div>
    </div>
  );
}

// ---------- menu bar ----------
export interface MenuItem {
  label: string;
  /** Letter to underline (and Alt+letter on the bar). */
  key?: string;
  accel?: string;
  icon?: IconName;
  checked?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  sep?: boolean;
}
export interface MenuDef {
  label: string;
  key: string;
  items: MenuItem[];
}

function Label({ text, k }: { text: string; k?: string }) {
  if (!k) return <>{text}</>;
  const i = text.toLowerCase().indexOf(k.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <span className="u">{text[i]}</span>
      {text.slice(i + 1)}
    </>
  );
}

export function MenuBar({ menus }: { menus: MenuDef[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const i = menus.findIndex((m) => m.key.toLowerCase() === e.key.toLowerCase());
        if (i >= 0) {
          e.preventDefault();
          setOpen(i);
        }
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menus]);
  return (
    <div className="menubar" ref={ref} role="menubar">
      {menus.map((m, i) => (
        <div
          key={m.label}
          className={`mi${open === i ? " open" : ""}`}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={open === i}
          style={{ position: "relative" }}
          onPointerDown={(e) => {
            e.preventDefault();
            setOpen(open === i ? null : i);
          }}
          onPointerEnter={() => open !== null && setOpen(i)}
        >
          <Label text={m.label} k={m.key} />
          {open === i ? (
            <div className="menu" role="menu" onPointerDown={(e) => e.stopPropagation()}>
              {m.items.map((it, j) =>
                it.sep ? (
                  <hr key={`s${j}`} />
                ) : (
                  <div
                    key={it.label}
                    role="menuitem"
                    aria-disabled={it.disabled}
                    className={`item${it.disabled ? " disabled" : ""}`}
                    onClick={() => {
                      if (it.disabled) return;
                      setOpen(null);
                      it.onClick?.();
                    }}
                  >
                    <span className="chk">{it.checked ? "✓" : ""}</span>
                    {it.icon ? <Icon name={it.icon} /> : null}
                    <span>
                      <Label text={it.label} k={it.key} />
                    </span>
                    {it.accel ? <span className="acc">{it.accel}</span> : null}
                  </div>
                ),
              )}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

// ---------- dialogs ----------
export function Dialog({ title, icon, onClose, children, width = 360, onHelp }: { title: string; icon?: IconName; onClose: () => void; children: ReactNode; width?: number; onHelp?: () => void }) {
  const at = { x: Math.max(10, (window.innerWidth - width) / 2), y: Math.max(10, window.innerHeight / 2 - 180) };
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <>
      <div className="modal-shield" onPointerDown={(e) => e.preventDefault()} />
      <Window title={title} icon={icon} floating at={at} width={width} onClose={onClose} onHelp={onHelp} className="dialog" zIndex={71}>
        <div className="dlg-body">{children}</div>
      </Window>
    </>
  );
}

export function MessageBox({ title, icon, text, onClose, buttons }: { title: string; icon: "info" | "warn" | "error"; text: ReactNode; onClose: () => void; buttons?: { label: string; primary?: boolean; onClick: () => void }[] }) {
  return (
    <Dialog title={title} onClose={onClose} width={400}>
      <div className="msg">
        <Icon name={icon} size={32} />
        <div style={{ paddingTop: 6 }}>{text}</div>
      </div>
      <div className="dlg-buttons center">
        {(buttons ?? [{ label: "OK", primary: true, onClick: onClose }]).map((b) => (
          <Button key={b.label} primary={b.primary} onClick={b.onClick} autoFocus={b.primary}>
            {b.label}
          </Button>
        ))}
      </div>
    </Dialog>
  );
}

// ---------- bar list ----------
export function Bars({ rows, alt }: { rows: { key: string | number; label: ReactNode; value: number; text: string; onClick?: () => void }[]; alt?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="bars">
      {rows.map((r) => {
        const inner = (
          <>
            <span className="lbl" title={typeof r.label === "string" ? r.label : undefined} role={r.onClick ? "link" : undefined} tabIndex={r.onClick ? 0 : undefined} onKeyDown={(e) => e.key === "Enter" && r.onClick?.()}>
              {r.label}
            </span>
            <span className={`bar${alt ? " alt" : ""}`}>
              <div style={{ width: `calc(${(100 * r.value) / max}% - 4px)` }} />
            </span>
            <span className="val">{r.text}</span>
          </>
        );
        return r.onClick ? (
          <span key={r.key} className="row-link" onClick={r.onClick}>
            {inner}
          </span>
        ) : (
          <span key={r.key} style={{ display: "contents" }}>
            {inner}
          </span>
        );
      })}
    </div>
  );
}

export function ErrorPanel({ error }: { error: unknown }) {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div className="banner-warn" style={{ background: "#fff" }}>
      <Icon name="error" />
      <span className="selectable">{msg}</span>
    </div>
  );
}

export function Loading({ text = "Loading…" }: { text?: string }) {
  return (
    <div className="center-fill">
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <Icon name="scan" /> {text}
      </span>
    </div>
  );
}
