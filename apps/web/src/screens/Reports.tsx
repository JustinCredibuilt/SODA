import { useState } from "react";
import { Button, ErrorPanel, GroupBox, Select, TextField } from "../kit/controls.tsx";
import { ChangeBars } from "../kit/charts.tsx";
import { Grid, type Column } from "../kit/Grid.tsx";
import { Icon, type IconName } from "../kit/Icon.tsx";
import { usePaged, useOp, type Params } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { AGE_LABEL, bytes, date, dateTime, num, pct, signedBytes, siteIcon, typeLabel, KIND_LABEL } from "../lib/format.ts";
import { href, navigate, setParams, useRoute } from "../lib/router.ts";
import { More, PageHead } from "./common.tsx";
import { StorageTrend } from "./StorageTrend.tsx";

interface ReportDef {
  id: string;
  label: string;
  icon: IconName;
  group: "Storage" | "Access" | "Governance";
  blurb: string;
  /** Reports that are just a filtered screen. */
  to?: string;
}

const REPORTS: ReportDef[] = [
  { id: "largest", label: "Largest files", icon: "doc", group: "Storage", blurb: "The biggest files anywhere, filtered by type or size." },
  { id: "stale", label: "Stale content", icon: "warn", group: "Storage", blurb: "Sites holding the most files nobody has touched in years." },
  { id: "duplicates", label: "Duplicate files", icon: "doc", group: "Storage", blurb: "Same name and size in more than one place, and the space they waste." },
  { id: "filetypes", label: "File types", icon: "chart", group: "Storage", blurb: "Storage by file extension." },
  { id: "growth", label: "Site growth", icon: "chart", group: "Storage", blurb: "Which sites grew or shrank between the last two scans." },
  { id: "onedrive", label: "OneDrive usage", icon: "cloud", group: "Storage", blurb: "Every OneDrive by size.", to: href("/sites", { kind: "onedrive" }) },
  { id: "anyone", label: "Anyone links", icon: "link", group: "Access", blurb: "Links that work for anyone, no sign-in needed.", to: href("/access", { tab: "links", scope: "anonymous" }) },
  { id: "external", label: "External users", icon: "person", group: "Access", blurb: "Guests and what they can reach.", to: href("/access", { tab: "external" }) },
  { id: "everyone", label: "Everyone grants", icon: "globe", group: "Access", blurb: "Content shared with Everyone or Everyone except external users.", to: href("/access", { tab: "everyone" }) },
  { id: "broken", label: "Broken inheritance", icon: "key", group: "Access", blurb: "Libraries with the most uniquely-permissioned items.", to: href("/access", { tab: "broken" }) },
  { id: "ownerless", label: "Ownerless sites", icon: "globe", group: "Governance", blurb: "Sites nobody owns.", to: href("/sites", { ownerless: "1" }) },
  { id: "inactive", label: "Inactive sites", icon: "scan", group: "Governance", blurb: "No activity beyond the inactive threshold.", to: href("/sites", { inactive: "1", sort: "activity" }) },
  { id: "empty", label: "Empty sites", icon: "folder", group: "Governance", blurb: "Sites with no files.", to: href("/sites", { empty: "1" }) },
  { id: "departed", label: "Departed users", icon: "warn", group: "Governance", blurb: "Disabled or long-inactive accounts that still have access or content.", to: href("/access", { tab: "departed" }) },
  { id: "locked", label: "Locked sites", icon: "lock", group: "Governance", blurb: "Sites nobody can open, usually departed users' OneDrives.", to: href("/sites", { status: "locked" }) },
];

export function Reports() {
  const r = useRoute();
  const id = r.parts[1];
  const rep = REPORTS.find((x) => x.id === id);
  if (rep && !rep.to) return <ReportView rep={rep} />;
  return <Catalogue />;
}

function Catalogue() {
  const r = useRoute();
  const group = r.params.get("g") ?? "All";
  const [sel, setSel] = useState<string | null>(null);
  const shown = REPORTS.filter((x) => group === "All" || x.group === group);
  const cur = REPORTS.find((x) => x.id === sel);
  useStatus(`${shown.length} report(s)`);
  useExport(null);
  const open = (x: ReportDef) => navigate(x.to ?? `/reports/${x.id}`);
  return (
    <>
      <PageHead icon="chart" title="Reports">
        <Select value={group} onChange={(e) => setParams({ g: e.target.value === "All" ? undefined : e.target.value })} options={["All", "Storage", "Access", "Governance"].map((g) => ({ value: g, label: g }))} style={{ width: 130 }} />
      </PageHead>
      <div className="sunken-panel" style={{ flex: 1 }}>
        <div className="big-icons" role="listbox">
          {shown.map((x) => (
            <div key={x.id} className={`big-icon${sel === x.id ? " sel" : ""}`} role="option" aria-selected={sel === x.id} tabIndex={0} onClick={() => setSel(x.id)} onDoubleClick={() => open(x)} onKeyDown={(e) => e.key === "Enter" && open(x)}>
              <Icon name={x.icon} size={32} />
              <span className="txt">{x.label}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="sunken-panel grey" style={{ flex: "none", minHeight: 40, display: "flex", alignItems: "center", gap: 8, padding: "4px 8px" }}>
        {cur ? (
          <>
            <Icon name={cur.icon} size={32} />
            <span style={{ flex: 1 }}>
              <b>{cur.label}</b> — {cur.blurb}
            </span>
            <Button primary onClick={() => open(cur)}>
              Open
            </Button>
          </>
        ) : (
          <span className="dim">Double-click a report to open it.</span>
        )}
      </div>
    </>
  );
}

function ReportView({ rep }: { rep: ReportDef }) {
  return (
    <>
      <div className="dim">
        <More onClick={() => navigate("/reports")}>Reports</More> › {rep.label}
      </div>
      <PageHead icon={rep.icon} title={rep.label} sub={rep.blurb} />
      {rep.id === "largest" ? <Largest /> : null}
      {rep.id === "stale" ? <Stale /> : null}
      {rep.id === "duplicates" ? <Duplicates /> : null}
      {rep.id === "filetypes" ? <FileTypes /> : null}
      {rep.id === "growth" ? <Growth /> : null}
    </>
  );
}

export interface FileRow {
  item_key: number;
  site_key: number;
  name: string;
  ext: string | null;
  path: string;
  size: number;
  modified_at: string | null;
  modified_by_name: string | null;
  site_title: string;
}

function useReport<T>(op: string, params: Params, label: string) {
  const q = usePaged<T>(op, params);
  useStatus(`${num(q.total ?? q.rows.length)}${q.hasNextPage && q.total == null ? "+" : ""} ${label}`);
  useExport(op, params);
  return q;
}

function Largest() {
  const r = useRoute();
  const { openProps } = useApp();
  const params = { ext: r.params.get("ext") ?? undefined, age: r.params.get("age") ?? undefined, minMb: r.params.get("min") ? Number(r.params.get("min")) : undefined, sort: r.params.get("sort") ?? undefined, dir: (r.params.get("dir") as "asc" | "desc" | null) ?? undefined };
  const q = useReport<FileRow>("files.largest", params, "file(s)");
  const [sel, setSel] = useState<number | null>(null);
  const [ext, setExt] = useState(params.ext ?? "");
  return (
    <>
      <div className="chips">
        <span>Type</span>
        <TextField value={ext} onChange={(e) => setExt(e.target.value.replace(/^\./, ""))} onBlur={() => setParams({ ext: ext || undefined })} onKeyDown={(e) => e.key === "Enter" && setParams({ ext: ext || undefined })} placeholder="e.g. mp4" style={{ width: 80 }} />
        <span>At least</span>
        <Select value={r.params.get("min") ?? ""} onChange={(e) => setParams({ min: e.target.value || undefined })} options={[{ value: "", label: "any size" }, { value: "100", label: "100 MB" }, { value: "1000", label: "1 GB" }, { value: "5000", label: "5 GB" }, { value: "10000", label: "10 GB" }]} style={{ width: 110 }} />
        <span>Last modified</span>
        <Select value={params.age ?? ""} onChange={(e) => setParams({ age: e.target.value || undefined })} options={[{ value: "", label: "any time" }, ...Object.entries(AGE_LABEL).map(([value, label]) => ({ value, label: `${label} ago` }))]} style={{ width: 150 }} />
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        id="largest"
        sort={params.sort ?? "size"}
        dir={params.dir}
        onSort={(k, d) => setParams({ sort: k, dir: d })}
        columns={fileCols}
        rows={q.rows}
        rowKey={(x) => x.item_key}
        icon={() => "doc"}
        selected={sel}
        onSelect={(x) => setSel(x.item_key)}
        onOpen={(x) => openProps({ type: "item", key: x.item_key, title: x.name })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
      />
    </>
  );
}

export const fileCols: Column<FileRow>[] = [
  { key: "name", label: "Name", width: 240, sort: "name" },
  { key: "size", label: "Size", width: 80, num: true, sort: "size", render: (x) => bytes(x.size) },
  { key: "site_title", label: "Site", width: 160, sort: "site" },
  { key: "modified_at", label: "Modified", width: 85, sort: "modified", render: (x) => date(x.modified_at) },
  { key: "modified_by_name", label: "Modified by", width: 130, sort: "modifiedBy" },
  { key: "path", label: "Path", fill: true, sort: "path", render: (x) => <span className="dim">{x.path}</span> },
];

interface StaleRow {
  site_key: number;
  title: string;
  kind: string;
  stale_files: number;
  stale_bytes: number;
  pct_stale: number;
}
function Stale() {
  const settings = useOp<{ staleDays: number }>("settings.get");
  const q = useReport<StaleRow>("files.stale", {}, "site(s)");
  const [sel, setSel] = useState<number | null>(null);
  return (
    <>
      <div className="dim">Files not modified for {num(settings.data?.staleDays ?? 1095)} days (change this in Settings).</div>
      <Grid
        id="stale"
        columns={[
          { key: "title", label: "Site", width: 240 },
          { key: "kind", label: "Kind", width: 105, render: (x) => KIND_LABEL[x.kind] ?? x.kind },
          { key: "stale_bytes", label: "Stale size", width: 90, num: true, render: (x) => bytes(x.stale_bytes) },
          { key: "stale_files", label: "Stale files", width: 85, num: true, render: (x) => num(x.stale_files) },
          { key: "pct_stale", label: "% of site", width: 70, num: true, render: (x) => pct(x.pct_stale) },
          { key: "pad", label: "", fill: true, render: () => "" },
        ]}
        rows={q.rows}
        rowKey={(x) => x.site_key}
        icon={(x) => siteIcon(x.kind)}
        selected={sel}
        onSelect={(x) => setSel(x.site_key)}
        onOpen={(x) => navigate(`/sites/${x.site_key}`)}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
      />
    </>
  );
}

interface DupRow {
  name: string;
  size: number;
  copies: number;
  wasted_bytes: number;
  sites: number;
  item_keys: number[];
}
function Duplicates() {
  const q = useReport<DupRow>("files.duplicates", {}, "set(s) of duplicates");
  const { openProps } = useApp();
  const [sel, setSel] = useState<string | null>(null);
  const key = (x: DupRow) => `${x.name}|${x.size}`;
  return (
    <>
      <div className="dim">Matched on name and size. Double-click to see one copy.</div>
      <Grid
        id="duplicates"
        columns={[
          { key: "name", label: "Name", width: 260 },
          { key: "size", label: "Size", width: 80, num: true, render: (x) => bytes(x.size) },
          { key: "copies", label: "Copies", width: 60, num: true },
          { key: "sites", label: "Sites", width: 50, num: true },
          { key: "wasted_bytes", label: "Wasted", width: 85, num: true, render: (x) => bytes(x.wasted_bytes) },
          { key: "pad", label: "", fill: true, render: () => "" },
        ]}
        rows={q.rows}
        rowKey={key}
        icon={() => "doc"}
        selected={sel}
        onSelect={(x) => setSel(key(x))}
        onOpen={(x) => x.item_keys[0] && openProps({ type: "item", key: x.item_keys[0], title: x.name })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
      />
    </>
  );
}

function FileTypes() {
  const q = useReport<{ ext: string | null; files: number; bytes: number; pct_bytes: number }>("reports.filetypes", {}, "file type(s)");
  const [sel, setSel] = useState<string | null>(null);
  const max = Math.max(1, ...q.rows.map((x) => x.bytes));
  return (
    <Grid
      id="filetypes"
      columns={[
        { key: "ext", label: "Type", width: 120, render: (x) => typeLabel(x.ext) },
        { key: "bytes", label: "Size", width: 85, num: true, render: (x) => bytes(x.bytes) },
        { key: "pct_bytes", label: "% storage", width: 70, num: true, render: (x) => pct(x.pct_bytes) },
        { key: "bar", label: "", width: 200, render: (x) => <span className="minibar teal" style={{ width: "100%" }}><div style={{ width: `calc(${(100 * x.bytes) / max}% - 2px)` }} /></span> },
        { key: "files", label: "Files", width: 85, num: true, render: (x) => num(x.files) },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      rows={q.rows}
      rowKey={(x) => x.ext ?? "(none)"}
      icon={() => "doc"}
      selected={sel}
      onSelect={(x) => setSel(x.ext ?? "(none)")}
      onOpen={(x) => x.ext && navigate(href("/reports/largest", { ext: x.ext }))}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
    />
  );
}

/** "20261214T090000Z-abc123" → local date and time */
function scanTime(id: string | undefined): string {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(id ?? "");
  return m ? dateTime(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : (id ?? "");
}

interface GrowthRow {
  site_key: number;
  title: string;
  storage_now: number;
  storage_before: number;
  delta_bytes: number;
  delta_pct: number | null;
}
function Growth() {
  const q = useReport<GrowthRow>("sites.growth", {}, "site(s) changed");
  const top = useOp<{ items: GrowthRow[] }>("sites.growth", { order: "movement", limit: 8 });
  const movers = (top.data?.items ?? []).filter((x) => x.delta_bytes);
  const first = q.first as unknown as { from?: string; to?: string } | undefined;
  const [sel, setSel] = useState<number | null>(null);
  return (
    <>
      <GroupBox label="Compared">
        {first?.from ? (
          <>
            {scanTime(first.from)} → {scanTime(first.to)} · <More onClick={() => navigate(`/scans/${first.to}`)}>See everything that changed…</More>
          </>
        ) : (
          "Needs at least two scans."
        )}
      </GroupBox>
      <div className="cards">
        <GroupBox label="Total storage at each scan">
          <StorageTrend />
        </GroupBox>
        {movers.length ? (
          <GroupBox label="Biggest changes">
            <ChangeBars rows={movers.map((x) => ({ key: x.site_key, label: x.title, value: x.delta_bytes, text: signedBytes(x.delta_bytes), onClick: () => navigate(`/sites/${x.site_key}`) }))} />
          </GroupBox>
        ) : null}
      </div>
      <Grid
        id="growth"
        columns={[
          { key: "title", label: "Site", width: 240 },
          { key: "storage_before", label: "Before", width: 85, num: true, render: (x) => bytes(x.storage_before) },
          { key: "storage_now", label: "Now", width: 85, num: true, render: (x) => bytes(x.storage_now) },
          { key: "delta_bytes", label: "Change", width: 90, num: true, render: (x) => (x.delta_bytes ? signedBytes(x.delta_bytes) : "") },
          { key: "delta_pct", label: "%", width: 60, num: true, render: (x) => (x.delta_pct == null ? "new" : pct(x.delta_pct)) },
          { key: "pad", label: "", fill: true, render: () => "" },
        ]}
        rows={q.rows}
        rowKey={(x) => x.site_key}
        icon={() => "globe"}
        selected={sel}
        onSelect={(x) => setSel(x.site_key)}
        onOpen={(x) => navigate(`/sites/${x.site_key}`)}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="No changes between the last two scans."
      />
    </>
  );
}
