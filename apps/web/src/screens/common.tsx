import type { ReactNode } from "react";
import { Icon, type IconName } from "../kit/Icon.tsx";

export function PageHead({ icon, title, sub, children }: { icon: IconName; title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <h1>
        <Icon name={icon} size={32} />
        {title}
      </h1>
      {sub ? <span className="dim">{sub}</span> : null}
      <span className="spacer" />
      {children}
    </div>
  );
}

export function Kpi({ icon, label, value, sub, onClick, alert, title }: { icon: IconName; label: string; value: ReactNode; sub?: ReactNode; onClick?: () => void; alert?: boolean; title?: string }) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag className={`kpi${alert ? " alert" : ""}${onClick ? " link" : ""}`} onClick={onClick} type={onClick ? "button" : undefined} title={title}>
      <span className="k-label">
        <Icon name={icon} /> {label}
      </span>
      <span className="k-value">{value}</span>
      {sub ? <span className="k-sub">{sub}</span> : null}
    </Tag>
  );
}

/** "Show more →" style link that looks like a 90s hyperlink. */
export function More({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className="link-btn" onClick={onClick} type="button">
      {children}
    </button>
  );
}

export function Chip({ on, onClick, children, icon }: { on: boolean; onClick: () => void; children: ReactNode; icon?: IconName }) {
  return (
    <button type="button" className={`btn small${on ? " on" : ""}`} onClick={onClick} aria-pressed={on}>
      <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
        {icon ? <Icon name={icon} /> : null}
        {children}
      </span>
    </button>
  );
}

export function ShareScope({ v }: { v: number }) {
  if (v === 3) return <span className="pill bad">Anyone</span>;
  if (v === 2) return <span className="pill warn">Org</span>;
  if (v === 1) return <span className="pill">People</span>;
  return null;
}
