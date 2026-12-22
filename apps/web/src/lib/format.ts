import type { IconName } from "../kit/Icon.tsx";

const units = ["bytes", "KB", "MB", "GB", "TB", "PB"];
/** Decimal units, matching the CLI and the SharePoint admin centre. */
export function bytes(n: number | null | undefined): string {
  if (n == null) return "";
  if (n < 1000) return `${n} ${n === 1 ? "byte" : "bytes"}`;
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toLocaleString("en-CA", { maximumFractionDigits: v < 10 ? 2 : v < 100 ? 1 : 0 })} ${units[i]}`;
}

export function num(n: number | null | undefined): string {
  if (n == null) return "";
  return n.toLocaleString("en-CA");
}

/** 1.2 M, 84.1 k */
export function compact(n: number | null | undefined): string {
  if (n == null) return "";
  if (n >= 1e6) return `${(n / 1e6).toLocaleString("en-CA", { maximumFractionDigits: 2 })} M`;
  if (n >= 1e4) return `${(n / 1e3).toLocaleString("en-CA", { maximumFractionDigits: 1 })} k`;
  return num(n);
}

export function pct(n: number | null | undefined): string {
  if (n == null) return "";
  return `${n.toLocaleString("en-CA", { maximumFractionDigits: 1 })}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function date(s: string | null | undefined): string {
  if (!s) return "";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
export function dateTime(s: string | null | undefined): string {
  if (!s) return "";
  const d = new Date(s);
  return `${date(s)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function ago(s: string | null | undefined): string {
  if (!s) return "never";
  const days = Math.floor((Date.now() - new Date(s).getTime()) / 86_400_000);
  if (days < 1) return "today";
  if (days < 60) return `${days} d ago`;
  if (days < 730) return `${Math.round(days / 30.4)} mo ago`;
  return `${(days / 365).toLocaleString("en-CA", { maximumFractionDigits: 1 })} y ago`;
}
export function duration(sec: number | null | undefined): string {
  if (sec == null) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export const KIND_LABEL: Record<string, string> = {
  team: "Team site",
  communication: "Communication",
  classic: "Classic",
  onedrive: "OneDrive",
  channel: "Channel",
  subsite: "Subsite",
  other: "Other",
};
export function siteIcon(kind: string | null | undefined, status?: string | null): IconName {
  if (status === "locked") return "lock";
  if (status === "access_denied" || status === "error") return "warn";
  if (kind === "onedrive") return "cloud";
  if (kind === "team" || kind === "channel") return "team";
  return "globe";
}
export function fileIcon(isFolder: boolean): IconName {
  return isFolder ? "folder" : "doc";
}
export const PRINCIPAL_LABEL: Record<string, string> = {
  user: "User",
  guest: "Guest",
  sp_group: "SharePoint group",
  group_m365: "Microsoft 365 group",
  group_security: "Security group",
  claim: "Special claim",
  app: "App",
};
export function principalIcon(kind: string): IconName {
  if (kind === "user" || kind === "guest") return "person";
  if (kind === "claim") return "globe";
  return "people";
}
export const SCOPE_LABEL: Record<string, string> = { anonymous: "Anyone", organization: "Organization", users: "Specific people" };

/** +1.2 GB / −300 MB */
export function signedBytes(n: number): string {
  return `${n < 0 ? "−" : "+"}${bytes(Math.abs(n))}`;
}
export function typeLabel(ext: string | null | undefined): string {
  return !ext || ext === "(none)" ? "(no extension)" : `.${ext}`;
}
/** Last-modified buckets, counted back from the scan. IDs match the API's `age` filter. */
export const AGE_LABEL: Record<string, string> = { "30d": "Under 30 days", "6m": "1–6 months", "1y": "6–12 months", "2y": "1–2 years", "3y": "2–3 years", older: "Over 3 years" };
export const AGE_SHORT: Record<string, string> = { "30d": "< 30 d", "6m": "1–6 mo", "1y": "6–12 mo", "2y": "1–2 y", "3y": "2–3 y", older: "> 3 y" };
