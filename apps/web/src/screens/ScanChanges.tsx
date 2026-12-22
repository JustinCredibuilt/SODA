import { useEffect, useState } from "react";
import { Check, ErrorPanel, GroupBox, Loading, TextField } from "../kit/controls.tsx";
import { ChangeBars } from "../kit/charts.tsx";
import { Grid, type Column } from "../kit/Grid.tsx";
import type { IconName } from "../kit/Icon.tsx";
import { useOp, usePaged } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { bytes, compact, dateTime, num, signedBytes, typeLabel } from "../lib/format.ts";
import { href, navigate, setParams, useRoute } from "../lib/router.ts";
import { Chip, More } from "./common.tsx";

export interface Diff {
  available: boolean;
  reason?: string;
  fromScanId: string;
  fromCreatedAt: string;
  permissionsCompared: boolean;
  baselineLibraries: number;
  baselineSites?: number;
  counts: { category: string; action: string; n: number; top: number; bytes: number }[];
  sites: { site_key: number; title: string; changes: number; added: number; modified: number; deleted: number; bytes: number }[];
  types: { ext: string; n: number; bytes: number }[];
}
interface ChangeRow {
  change_key: number;
  category: string;
  action: string;
  nested: boolean;
  site_key: number | null;
  site_title: string | null;
  library: string | null;
  drive_key: number | null;
  item_key: number | null;
  name: string;
  path: string | null;
  what: string | null;
  principal_key: number | null;
  principal: string | null;
  before_value: string | null;
  after_value: string | null;
  size_before: number | null;
  size_after: number | null;
  delta_bytes: number;
  files: number | null;
  changed_at: string | null;
  by_name: string | null;
}

const ICON: Record<string, IconName> = { site: "globe", library: "drive", folder: "folder", file: "doc", permission: "key", link: "link", member: "people", person: "person" };
const NOUN: Record<string, string> = { site: "Site", library: "Library", folder: "Folder", file: "File", link: "Link", member: "Member", person: "Account" };
const SPECIAL: Record<string, string> = {
  "permission.granted": "Access granted",
  "permission.revoked": "Access removed",
  "permission.changed": "Access changed",
  "permission.unique": "Inheritance broken",
  "permission.inherited": "Inheritance restored",
  "link.deleted": "Link removed",
  "member.deleted": "Member removed",
  "person.added": "Guest added",
};
const label = (r: ChangeRow) => SPECIAL[`${r.category}.${r.action}`] ?? `${NOUN[r.category] ?? r.category} ${r.action}`;
const PLUS = new Set(["added", "granted", "enabled"]);
const MINUS = new Set(["deleted", "revoked", "disabled"]);

/** Views over the log. Each is a set of categories and actions, sent to the server. */
const VIEWS: { id: string; label: string; category?: string; action?: string }[] = [
  { id: "all", label: "Everything" },
  { id: "added", label: "Files added", category: "file", action: "added" },
  { id: "modified", label: "Files modified", category: "file", action: "modified" },
  { id: "deleted", label: "Files deleted", category: "file", action: "deleted" },
  { id: "moved", label: "Moved or renamed", category: "file,folder", action: "moved,renamed" },
  { id: "folders", label: "Folders", category: "folder", action: "added,deleted" },
  { id: "sites", label: "Sites and libraries", category: "site,library" },
  { id: "access", label: "Access", category: "permission,link,member,person" },
];

function detail(r: ChangeRow): string {
  const arrow = r.before_value !== null || r.after_value !== null ? `${r.before_value ?? "none"} → ${r.after_value ?? "none"}` : "";
  if (r.category === "file" && r.action === "modified") return r.size_before === r.size_after ? bytes(r.size_after) : `${bytes(r.size_before)} → ${bytes(r.size_after)}`;
  if (r.action === "renamed" && !r.what) return `was ${r.before_value ?? ""}`;
  if (r.action === "moved") return `from ${r.before_value ?? ""}`;
  if (r.category === "person") return arrow && r.action !== "added" ? arrow : "";
  const value = r.before_value === null ? (r.after_value ?? "") : r.after_value === null ? `was ${r.before_value}` : arrow;
  if (r.principal) return value ? `${r.principal}: ${value}` : r.principal;
  if (r.what) return `${r.what}: ${arrow}`;
  if (value) return value;
  return [r.files != null ? `${num(r.files)} file${r.files === 1 ? "" : "s"}` : "", bytes(r.size_after ?? r.size_before)].filter(Boolean).join(", ");
}

export function ChangeLog({ scanId, diff }: { scanId: string; diff: Diff }) {
  const r = useRoute();
  const { openProps, message } = useApp();
  const p = r.params;
  const view = VIEWS.find((v) => v.id === p.get("show")) ?? VIEWS[0]!;
  const all = p.get("all") === "1";
  const siteKey = p.get("site") ? Number(p.get("site")) : undefined;
  const [text, setText] = useState(p.get("q") ?? "");
  useEffect(() => {
    const t = setTimeout(() => setParams({ q: text.trim() || undefined }), 300);
    return () => clearTimeout(t);
  }, [text]);
  const params = { scanId, category: view.category, action: view.action, siteKey, search: p.get("q") ?? undefined, nested: all, sort: p.get("sort") ?? undefined, dir: (p.get("dir") as "asc" | "desc" | null) ?? undefined };
  const q = usePaged<ChangeRow>("scans.changes", params);
  const [sel, setSel] = useState<number | null>(null);
  useStatus(q.total != null ? `${num(q.total)} change(s)` : "");
  useExport("scans.changes", params);

  const count = (v: (typeof VIEWS)[number]) =>
    diff.counts.filter((c) => (!v.category || v.category.split(",").includes(c.category)) && (!v.action || v.action.split(",").includes(c.action))).reduce((n, c) => n + (all ? c.n : c.top), 0);
  const inside = diff.counts.reduce((n, c) => n + c.n - c.top, 0);
  const net = diff.counts.filter((c) => c.category === "file").reduce((n, c) => n + c.bytes, 0);
  const siteTitle = siteKey ? (diff.sites.find((s) => s.site_key === siteKey)?.title ?? q.rows[0]?.site_title ?? "this site") : null;

  const open = (x: ChangeRow) => {
    if (x.category === "person" || x.category === "member") {
      if (x.principal_key) navigate(href("/people", { p: x.principal_key }));
      return;
    }
    if (x.action === "deleted" && x.category !== "link")
      return message({ title: x.name, icon: "info", text: `This ${x.category} is gone. It was in ${[x.site_title, x.library].filter(Boolean).join(" › ")}${x.path && x.item_key ? x.path : ""}.` });
    const tab = x.category === "permission" ? "access" : x.category === "link" ? "sharing" : undefined;
    if (x.item_key) openProps({ type: "item", key: x.item_key, title: x.name, tab });
    else if (x.category === "library" && x.drive_key) navigate(href(`/sites/${x.site_key}`, { tab: "content", drive: x.drive_key }));
    else if (x.site_key) openProps({ type: "site", key: x.site_key, title: x.site_title ?? x.name, tab: tab === "sharing" ? "access" : tab });
  };

  const cols: Column<ChangeRow>[] = [
    {
      key: "action",
      label: "Change",
      width: 150,
      sort: "action",
      render: (x) => (
        <>
          <span className={`chg ${PLUS.has(x.action) ? "add" : MINUS.has(x.action) ? "del" : "mod"}`}>{PLUS.has(x.action) ? "+" : MINUS.has(x.action) ? "−" : "~"}</span> {label(x)}
        </>
      ),
    },
    { key: "name", label: "Name", width: 210, sort: "name" },
    { key: "detail", label: "Details", width: 230, noSort: true, render: detail },
    { key: "delta_bytes", label: "Size change", width: 85, num: true, sort: "size", render: (x) => (x.delta_bytes ? signedBytes(x.delta_bytes) : "") },
    { key: "site_title", label: "Site", width: 150, sort: "site" },
    { key: "changed_at", label: "Date", width: 115, sort: "at", title: "When it was created, or last modified. Microsoft 365 doesn't say when something was deleted, moved or renamed.", render: (x) => (x.action === "deleted" && x.category !== "link" ? "" : dateTime(x.changed_at)) },
    { key: "by_name", label: "By", width: 115, sort: "by" },
    { key: "path", label: "Location", fill: true, sort: "path", render: (x) => <span className="dim">{x.item_key ? `${x.library ?? ""}${x.path ?? ""}` : (x.path ?? "")}</span> },
  ];

  return (
    <>
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span>
          Compared with the scan of <More onClick={() => navigate(`/scans/${diff.fromScanId}`)}>{dateTime(diff.fromCreatedAt)}</More>. Files: <b>{net ? signedBytes(net) : "no change in size"}</b>.
          {!diff.permissionsCompared ? " Permissions weren't compared: that takes two scans in a row that read them." : ""}
          {diff.baselineLibraries || diff.baselineSites
            ? ` Read for the first time, so not listed as changes: ${[diff.baselineSites ? `${num(diff.baselineSites)} ${diff.baselineSites === 1 ? "site" : "sites"}` : "", diff.baselineLibraries ? `${num(diff.baselineLibraries)} ${diff.baselineLibraries === 1 ? "library" : "libraries"}` : ""].filter(Boolean).join(" and ")}.`
            : ""}
        </span>
      </div>
      <div className="chips">
        {VIEWS.filter((v) => v.id === "all" || v.id === view.id || count(v) > 0).map((v) => (
          <Chip key={v.id} on={v.id === view.id} onClick={() => setParams({ show: v.id === "all" ? undefined : v.id })}>
            {v.label} ({compact(count(v))})
          </Chip>
        ))}
        {siteKey ? (
          <Chip on onClick={() => setParams({ site: undefined })} icon="globe">
            {siteTitle} ✕
          </Chip>
        ) : null}
        <span style={{ flex: 1 }} />
        <TextField value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by name, path or person" style={{ width: 190 }} />
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        id="changes"
        columns={cols}
        rows={q.rows}
        rowKey={(x) => x.change_key}
        icon={(x) => ICON[x.category] ?? "doc"}
        selected={sel}
        onSelect={(x) => setSel(x.change_key)}
        onOpen={open}
        sort={params.sort}
        dir={params.dir}
        onSort={(k, d) => setParams({ sort: k, dir: d })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty={diff.counts.length ? "No changes match." : "Nothing changed since the scan before."}
      />
      {inside || all ? <Check label={`Show every detail, like the files in a deleted folder or who can open an item that stopped inheriting (${num(inside)} more)`} checked={all} onChange={() => setParams({ all: !all || undefined })} /> : null}
    </>
  );
}

export function ChangeGraphs({ diff }: { diff: Diff }) {
  const sites = diff.sites.filter((s) => s.bytes !== 0);
  const types = diff.types.filter((t) => t.bytes !== 0);
  useStatus(`${num(diff.counts.reduce((n, c) => n + c.top, 0))} change(s)`);
  useExport(null);
  if (!sites.length && !types.length) return <div className="center-fill">No files changed size since the scan before.</div>;
  const filter = (patch: Record<string, string | number | undefined>) => setParams({ tab: undefined, show: undefined, q: undefined, site: undefined, ...patch }, { replace: false });
  return (
    <div className="cards">
      <GroupBox label="Size change by site (current files)">
        <ChangeBars rows={sites.map((s) => ({ key: s.site_key, label: s.title, value: s.bytes, text: signedBytes(s.bytes), title: `${s.title}: ${num(s.added)} files added, ${num(s.modified)} modified, ${num(s.deleted)} deleted`, onClick: () => filter({ site: s.site_key }) }))} />
      </GroupBox>
      <GroupBox label="Size change by file type">
        <ChangeBars rows={types.map((t) => ({ key: t.ext, label: typeLabel(t.ext), value: t.bytes, text: signedBytes(t.bytes), title: `${typeLabel(t.ext)}: ${num(t.n)} files changed` }))} />
      </GroupBox>
    </div>
  );
}

export function useDiff(scanId: string, enabled: boolean) {
  return useOp<Diff>("scans.diff", { scanId }, { enabled });
}

/** Loading and "nothing to compare" states shared by both tabs. */
export function DiffGate({ q, children }: { q: ReturnType<typeof useDiff>; children: (d: Diff) => React.ReactNode }) {
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!q.data) return <Loading text="Comparing with the scan before…" />;
  if (!q.data.available) return <div className="center-fill">{q.data.reason}</div>;
  return <>{children(q.data)}</>;
}
