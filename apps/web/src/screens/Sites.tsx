import { useEffect, useState } from "react";
import { ColumnChart, TrendChart } from "../kit/charts.tsx";
import { Bars, Button, ErrorPanel, GroupBox, Loading, Tabs, TextField } from "../kit/controls.tsx";
import { Grid, type Column } from "../kit/Grid.tsx";
import { Icon } from "../kit/Icon.tsx";
import { usePaged, useOp } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { AGE_LABEL, AGE_SHORT, KIND_LABEL, ago, bytes, date, dateTime, num, pct, principalIcon, PRINCIPAL_LABEL, siteIcon, typeLabel } from "../lib/format.ts";
import { href, navigate, principalHref, setParams, useRoute } from "../lib/router.ts";
import { Chip, Kpi, More, PageHead } from "./common.tsx";
import { ExplorerPane } from "./Explorer.tsx";
import { LinksGrid } from "./Access.tsx";
import { fileCols, type FileRow } from "./Reports.tsx";

export interface SiteRow {
  site_key: number;
  title: string;
  url: string;
  kind: string;
  storage_used: number;
  storage_quota: number | null;
  file_count: number;
  stale_bytes: number;
  hidden_bytes: number;
  last_activity: string | null;
  owner_count: number;
  anyone_links: number;
  org_links: number;
  external_principals: number;
  unique_perm_objects: number;
  scan_status: string;
}

const STATUS_LABEL: Record<string, string> = { ok: "", locked: "Locked", access_denied: "No access", error: "Error" };

export function Sites() {
  const r = useRoute();
  const { openProps } = useApp();
  const settings = useOp<{ inactiveSiteDays: number }>("settings.get");
  const inactiveDays = settings.data?.inactiveSiteDays ?? 180;
  const p = r.params;
  const params = {
    kind: p.get("kind") ?? undefined,
    search: p.get("q") ?? undefined,
    ownerless: p.get("ownerless") === "1",
    inactiveDays: p.get("inactive") === "1" ? inactiveDays : undefined,
    empty: p.get("empty") === "1",
    anyoneLinks: p.get("anyone") === "1",
    scanStatus: p.get("status") ?? undefined,
    sort: p.get("sort") ?? "storage",
    dir: (p.get("dir") as "asc" | "desc" | null) ?? undefined,
  };
  const q = usePaged<SiteRow>("sites.list", params);
  const [sel, setSel] = useState<number | null>(null);
  const [text, setText] = useState(params.search ?? "");
  useEffect(() => {
    const t = setTimeout(() => setParams({ q: text.length >= 2 ? text : undefined }), 300);
    return () => clearTimeout(t);
  }, [text]);
  useStatus(q.total != null ? `${num(q.total)} site(s)` : "");
  useExport("sites.list", params);

  const toggle = (k: string, v = "1") => setParams({ [k]: p.get(k) === v ? undefined : v });
  const selected = q.rows.find((x) => x.site_key === sel);

  const cols: Column<SiteRow>[] = [
    { key: "title", label: "Site", width: 250, sort: "title", render: (s) => s.title || s.url },
    { key: "kind", label: "Kind", width: 105, sort: "kind", render: (s) => KIND_LABEL[s.kind] ?? s.kind },
    { key: "storage_used", label: "Used", width: 85, num: true, sort: "storage", render: (s) => bytes(s.storage_used) },
    { key: "pct", label: "% quota", width: 60, num: true, sort: "quota", render: (s) => (s.storage_quota ? pct((100 * s.storage_used) / s.storage_quota) : "") },
    { key: "hidden_bytes", label: "Not in files", width: 80, num: true, sort: "hidden", render: (s) => (s.hidden_bytes >= 1e6 ? bytes(s.hidden_bytes) : ""), title: "Storage used that isn't in any file SODA can list: older versions, recycle bins and hidden content" },
    { key: "file_count", label: "Files", width: 75, num: true, sort: "files", render: (s) => num(s.file_count) },
    { key: "stale_bytes", label: "Stale", width: 80, num: true, sort: "stale", render: (s) => bytes(s.stale_bytes), title: "Files untouched for longer than the stale threshold" },
    { key: "last_activity", label: "Last activity", width: 95, sort: "activity", render: (s) => ago(s.last_activity) },
    { key: "owner_count", label: "Owners", width: 55, num: true, sort: "owners", render: (s) => (s.owner_count === 0 ? <b style={{ color: "#800000" }}>0</b> : num(s.owner_count)) },
    { key: "anyone_links", label: "Anyone", width: 60, num: true, sort: "anyone", render: (s) => num(s.anyone_links) },
    { key: "external_principals", label: "External", width: 65, num: true, sort: "external", render: (s) => num(s.external_principals) },
    { key: "unique_perm_objects", label: "Unique perms", width: 85, num: true, sort: "unique", render: (s) => num(s.unique_perm_objects) },
    { key: "scan_status", label: "Scan", width: 70, sort: "status", render: (s) => STATUS_LABEL[s.scan_status] ?? s.scan_status },
    { key: "url", label: "URL", fill: true, sort: "url", render: (s) => <span className="dim">{s.url.replace(/^https:\/\//, "")}</span> },
  ];

  return (
    <>
      <PageHead icon="globe" title="Sites" sub={q.total != null ? `${num(q.total)} found` : undefined}>
        <Button icon="info" disabled={!selected} onClick={() => selected && openProps({ type: "site", key: selected.site_key, title: selected.title })}>
          Properties
        </Button>
        <Button disabled={!selected} onClick={() => selected && navigate(`/sites/${selected.site_key}`)}>
          Open
        </Button>
      </PageHead>
      <div className="chips">
        <Chip on={params.kind === "sharepoint"} onClick={() => toggle("kind", "sharepoint")} icon="globe">
          SharePoint
        </Chip>
        <Chip on={params.kind === "onedrive"} onClick={() => toggle("kind", "onedrive")} icon="cloud">
          OneDrive
        </Chip>
        <Chip on={params.kind === "team"} onClick={() => toggle("kind", "team")} icon="team">
          Teams
        </Chip>
        <Chip on={params.kind === "subsite"} onClick={() => toggle("kind", "subsite")}>
          Subsites
        </Chip>
        <Chip on={params.ownerless} onClick={() => toggle("ownerless")}>
          No owner
        </Chip>
        <Chip on={!!params.inactiveDays} onClick={() => toggle("inactive")}>
          Inactive {inactiveDays} d
        </Chip>
        <Chip on={params.empty} onClick={() => toggle("empty")}>
          Empty
        </Chip>
        <Chip on={params.anyoneLinks} onClick={() => toggle("anyone")} icon="link">
          Anyone links
        </Chip>
        <Chip on={params.scanStatus === "locked"} onClick={() => toggle("status", "locked")} icon="lock">
          Locked
        </Chip>
        <span style={{ flex: 1 }} />
        <TextField value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by title or URL" style={{ width: 200 }} />
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        columns={cols}
        rows={q.rows}
        rowKey={(s) => s.site_key}
        icon={(s) => siteIcon(s.kind, s.scan_status)}
        selected={sel}
        onSelect={(s) => setSel(s.site_key)}
        onOpen={(s) => navigate(`/sites/${s.site_key}`)}
        id="sites"
        sort={params.sort}
        dir={params.dir}
        onSort={(k, d) => setParams({ sort: k, dir: d })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="No sites match these filters."
      />
    </>
  );
}

interface SubsiteRow {
  site_key: number;
  title: string;
  file_count: number;
  folder_count: number;
  file_bytes: number;
}

interface SiteDetailData {
  parent: { site_key: number; title: string } | null;
  subsites: SubsiteRow[];
  site: SiteRow & { template: string; created_at: string; drive_count: number; folder_count: number; file_bytes: number; stale_files: number; sensitivity: string | null; sharing_cap: string | null; lock_state: string | null; is_teams: boolean };
  owner: { display_name: string; upn: string } | null;
  libraries: { drive_key: number; name: string; drive_type: string; web_url: string; root_key: number; file_count: number; folder_count: number; file_bytes: number }[];
  fileTypes: { ext: string | null; files: number; bytes: number }[];
  age: { id: string; bucket: string; files: number; bytes: number }[];
  trend: { scan_id: string; scanned_at: string; storage_used: number; file_count: number }[];
}

export function SiteDetail({ siteKey }: { siteKey: number }) {
  const r = useRoute();
  const tab = r.params.get("tab") ?? "storage";
  const q = useOp<SiteDetailData>("sites.get", { siteKey });
  const { openProps } = useApp();
  useStatus(q.data ? `${q.data.site.title} · ${bytes(q.data.site.storage_used)}` : "");
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!q.data) return <Loading />;
  const { site, libraries } = q.data;

  return (
    <>
      <div className="dim">
        <More onClick={() => navigate("/sites")}>Sites</More> ›{" "}
        {q.data.parent ? (
          <>
            <More onClick={() => navigate(`/sites/${q.data!.parent!.site_key}`)}>{q.data.parent.title}</More> ›{" "}
          </>
        ) : null}
        {q.data.parent ? site.title.replace(`${q.data.parent.title} › `, "") : site.title}
      </div>
      <PageHead
        icon={siteIcon(site.kind, site.scan_status)}
        title={site.title}
        sub={
          <>
            {KIND_LABEL[site.kind] ?? site.kind}
            {site.sensitivity ? ` · ${site.sensitivity}` : ""}
            {site.scan_status !== "ok" ? ` · ${STATUS_LABEL[site.scan_status]}` : ""}
          </>
        }
      >
        <Button icon="info" onClick={() => openProps({ type: "site", key: site.site_key, title: site.title })}>
          Properties
        </Button>
        <Button icon="globe" onClick={() => window.open(site.url, "_blank", "noopener")}>
          Open in SharePoint
        </Button>
      </PageHead>
      <div className="dim selectable" style={{ marginTop: -4 }}>
        {site.url}
      </div>
      <Tabs
        tabs={[
          { id: "storage", label: "Storage", icon: "drive" },
          { id: "files", label: "Files", icon: "doc" },
          { id: "content", label: "Content", icon: "folderOpen" },
          { id: "access", label: "Access", icon: "key" },
          { id: "sharing", label: "Sharing", icon: "link" },
        ]}
        value={tab}
        onChange={(t) => setParams({ ...NO_FILE_FILTERS, tab: t === "storage" ? undefined : t })}
        bodyStyle={tab === "storage" ? { overflow: "auto" } : undefined}
      >
        {tab === "storage" ? <SiteStorage d={q.data} /> : null}
        {tab === "files" ? <SiteFiles d={q.data} /> : null}
        {tab === "content" ? <ExplorerPane siteKey={site.site_key} libraries={libraries} /> : null}
        {tab === "access" ? <SiteAccess siteKey={site.site_key} /> : null}
        {tab === "sharing" ? <LinksGrid siteKey={site.site_key} /> : null}
      </Tabs>
    </>
  );
}

const NO_FILE_FILTERS = { show: undefined, ext: undefined, age: undefined, fq: undefined, fsort: undefined, fdir: undefined };
/** Open the Files tab on a filtered list. A new history entry, so Back returns to the figures. */
const showFiles = (filter: Partial<Record<keyof typeof NO_FILE_FILTERS, string>> = {}) => setParams({ ...NO_FILE_FILTERS, tab: "files", ...filter }, { replace: false });

/** The files behind a site's figures: all, stale, one type, one age bucket, or any mix. Filters live in the URL. */
function SiteFiles({ d }: { d: SiteDetailData }) {
  const r = useRoute();
  const { openProps } = useApp();
  const s = d.site;
  const p = r.params;
  const show = p.get("show"); // storage | stale
  const params = {
    siteKey: s.site_key,
    ext: p.get("ext") ?? undefined,
    age: p.get("age") ?? undefined,
    stale: show === "stale",
    search: p.get("fq") ?? undefined,
    sort: p.get("fsort") ?? "size",
    dir: (p.get("fdir") as "asc" | "desc" | null) ?? undefined,
  };
  const q = usePaged<FileRow>("files.largest", params);
  const [sel, setSel] = useState<number | null>(null);
  const [text, setText] = useState(params.search ?? "");
  useEffect(() => {
    const t = setTimeout(() => setParams({ fq: text.trim() || undefined }), 300);
    return () => clearTimeout(t);
  }, [text]);
  const total = (q.first as { totalBytes?: number } | undefined)?.totalBytes;
  useStatus(q.total != null ? `${num(q.total)} file(s) · ${bytes(total)}` : "");
  useExport("files.largest", params);
  const other = notInFiles(d);
  return (
    <>
      {show === "storage" ? (
        <GroupBox label="What the storage is made of" style={{ flex: "none" }}>
          <Bars
            rows={[
              ...d.libraries.map((l) => ({ key: l.drive_key, label: l.name, value: l.file_bytes, text: bytes(l.file_bytes), onClick: () => setParams({ ...NO_FILE_FILTERS, tab: "content", drive: l.drive_key, folder: l.root_key }, { replace: false }) })),
              ...d.subsites.map((x) => ({ key: `s${x.site_key}`, label: subName(x, s.title), value: x.file_bytes, text: bytes(x.file_bytes), onClick: () => navigate(`/sites/${x.site_key}`) })),
              ...(other > 0 ? [{ key: "other", label: "Older versions, recycle bin and other", value: other, text: bytes(other) }] : []),
            ]}
          />
        </GroupBox>
      ) : null}
      <div className="chips">
        <Chip on={params.stale} onClick={() => setParams({ show: params.stale ? undefined : "stale" })} icon="warn">
          Stale
        </Chip>
        {Object.entries(AGE_LABEL).map(([id, label]) => (
          <Chip key={id} on={params.age === id} onClick={() => setParams({ age: params.age === id ? undefined : id })}>
            {label}
          </Chip>
        ))}
        {params.ext ? (
          <Chip on onClick={() => setParams({ ext: undefined })} icon="doc">
            {typeLabel(params.ext)} ✕
          </Chip>
        ) : null}
        <span style={{ flex: 1 }} />
        <span>{q.total != null ? `${num(q.total)} files, ${bytes(total)}` : ""}</span>
        <TextField value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by name" style={{ width: 150 }} />
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        id="site-files"
        columns={fileCols.filter((c) => c.key !== "site_title")}
        rows={q.rows}
        rowKey={(x) => x.item_key}
        icon={() => "doc"}
        selected={sel}
        onSelect={(x) => setSel(x.item_key)}
        onOpen={(x) => openProps({ type: "item", key: x.item_key, title: x.name })}
        sort={params.sort}
        dir={params.dir}
        onSort={(k, dir) => setParams({ fsort: k, fdir: dir })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty={s.file_count ? "No files match." : "No files in this site, or its content hasn't been scanned."}
      />
    </>
  );
}

/** Storage SharePoint reports beyond the files in this site and its subsites. */
const notInFiles = (d: SiteDetailData) => (d.site.kind === "subsite" ? 0 : Math.max(0, d.site.storage_used - d.site.file_bytes - d.subsites.reduce((n, x) => n + x.file_bytes, 0)));
/** "Parent › IT" → "IT" when listed under its parent. */
const subName = (x: SubsiteRow, parent: string) => (x.title.startsWith(`${parent} › `) ? x.title.slice(parent.length + 3) : x.title);

function SiteStorage({ d }: { d: SiteDetailData }) {
  const s = d.site;
  useStatus(`${s.title} · ${bytes(s.storage_used)}`);
  const hidden = notInFiles(d);
  const inSubs = d.subsites.reduce((n, x) => n + x.file_bytes, 0);
  const { openProps } = useApp();
  return (
    <>
      <div className="kpis">
        <Kpi icon="drive" label="Storage used" value={bytes(s.storage_used)} sub={d.parent ? `current files; counted in ${d.parent.title}` : hidden >= 1e9 && hidden > s.storage_used * 0.1 ? `${bytes(hidden)} isn't in current files` : s.storage_quota ? `of ${bytes(s.storage_quota)} (${pct((100 * s.storage_used) / s.storage_quota)})` : "no quota reported"} onClick={() => showFiles({ show: "storage" })} title="Show what takes up the space" />
        <Kpi icon="doc" label="Current files" value={bytes(s.file_bytes)} sub={`${num(s.file_count)} files${d.subsites.length ? ` · ${bytes(inSubs)} more in ${num(d.subsites.length)} subsite${d.subsites.length === 1 ? "" : "s"}` : ` · ${num(s.folder_count)} folders`}`} title="Storage used includes version history and the recycle bin; this is current files only. Click to list them." onClick={() => showFiles()} />
        <Kpi icon="warn" label="Stale" value={bytes(s.stale_bytes)} sub={`${num(s.stale_files)} files`} onClick={() => showFiles({ show: "stale" })} title="List the stale files" />
        <Kpi icon="person" label="Owner" value={<span style={{ fontSize: 12 }}>{d.owner?.display_name ?? (s.owner_count ? `${s.owner_count} owner(s)` : "None")}</span>} sub={s.owner_count === 0 ? "No owner found" : undefined} alert={s.owner_count === 0} onClick={() => openProps({ type: "site", key: s.site_key, title: s.title, tab: "access" })} title="Show owners and who has access" />
        <Kpi icon="scan" label="Last activity" value={<span style={{ fontSize: 12 }}>{ago(s.last_activity)}</span>} sub={`Created ${date(s.created_at)}`} onClick={() => showFiles({ fsort: "modified" })} title="List the most recently modified files" />
      </div>
      <div className="cards">
        {d.subsites.length ? (
          <GroupBox label="Subsites">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Subsite</th>
                  <th className="num">Size</th>
                  <th className="num">Files</th>
                  <th className="num">Folders</th>
                </tr>
              </thead>
              <tbody>
                {d.subsites.map((x) => (
                  <tr key={x.site_key} className="link" onClick={() => navigate(`/sites/${x.site_key}`)}>
                    <td>
                      <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                        <Icon name="globe" /> {subName(x, s.title)}
                      </span>
                    </td>
                    <td className="num">{bytes(x.file_bytes)}</td>
                    <td className="num">{num(x.file_count)}</td>
                    <td className="num">{num(x.folder_count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </GroupBox>
        ) : null}
        <GroupBox label="Libraries">
          <table className="tbl">
            <thead>
              <tr>
                <th>Library</th>
                <th className="num">Size</th>
                <th className="num">Files</th>
                <th className="num">Folders</th>
              </tr>
            </thead>
            <tbody>
              {d.libraries.map((l) => (
                <tr key={l.drive_key} className="link" onClick={() => setParams({ tab: "content", drive: l.drive_key, folder: l.root_key })}>
                  <td>
                    <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                      <Icon name="drive" /> {l.name}
                    </span>
                  </td>
                  <td className="num">{bytes(l.file_bytes)}</td>
                  <td className="num">{num(l.file_count)}</td>
                  <td className="num">{num(l.folder_count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </GroupBox>
        <GroupBox label="Files by last modified">
          <ColumnChart label="Storage by when files were last modified" data={d.age.map((a) => ({ key: a.id, label: AGE_SHORT[a.id] ?? a.bucket, value: a.bytes, text: bytes(a.bytes), tip: [AGE_LABEL[a.id] ?? a.bucket, `${bytes(a.bytes)} in ${num(a.files)} files`], onClick: () => showFiles({ age: a.id }) }))} />
        </GroupBox>
        <GroupBox label="Storage by file type">
          <Bars alt rows={d.fileTypes.slice(0, 8).map((f) => ({ key: f.ext ?? "-", label: typeLabel(f.ext), value: f.bytes, text: `${bytes(f.bytes)} · ${num(f.files)} files`, onClick: () => showFiles({ ext: f.ext ?? "(none)" }) }))} />
        </GroupBox>
        <GroupBox label="Storage across scans">
          {d.trend.length > 1 ? (
            <TrendChart label="Storage at each scan" format={bytes} points={d.trend.slice(-60).map((t) => ({ key: t.scan_id, at: t.scanned_at, value: t.storage_used, tip: [bytes(t.storage_used), dateTime(t.scanned_at), `${num(t.file_count)} files`], onClick: () => navigate(href(`/scans/${t.scan_id}`, { site: s.site_key })) }))} />
          ) : (
            <div className="dim">The graph appears after the second scan.</div>
          )}
        </GroupBox>
      </div>
    </>
  );
}

interface WhoData {
  inheritedFrom: { kind: string; url: string; unique: boolean } | null;
  principals: { principal_key: number; kind: string; display_name: string; upn: string | null; is_external: boolean; role: string; members: number }[];
}

export function WhoGrid({ siteKey, itemKey }: { siteKey?: number; itemKey?: number }) {
  const q = useOp<WhoData>("access.who", { siteKey, itemKey });
  const [sel, setSel] = useState<number | null>(null);
  if (q.error) return <ErrorPanel error={q.error} />;
  const cols: Column<WhoData["principals"][number]>[] = [
    { key: "display_name", label: "Name", width: 230 },
    { key: "kind", label: "Type", width: 130, render: (p) => (p.is_external ? "Guest / external" : (PRINCIPAL_LABEL[p.kind] ?? p.kind)) },
    { key: "role", label: "Permission", width: 100 },
    { key: "members", label: "Members", width: 70, num: true, render: (p) => (p.kind === "user" || p.kind === "guest" ? "" : num(p.members)) },
    { key: "upn", label: "Account", fill: true, render: (p) => <span className="dim">{p.upn ?? ""}</span> },
  ];
  return (
    <>
      {q.data?.inheritedFrom ? <div className="dim">{q.data.inheritedFrom.unique ? "Unique permissions set here." : `Inherits from the ${q.data.inheritedFrom.kind}.`}</div> : null}
      <Grid
        id="who"
        columns={cols}
        rows={q.data?.principals ?? []}
        rowKey={(p) => p.principal_key}
        icon={(p) => principalIcon(p.kind)}
        selected={sel}
        onSelect={(p) => setSel(p.principal_key)}
        onOpen={(p) => navigate(principalHref(p))}
        loading={q.isFetching}
        empty="No permission data. Run a scan with Permissions depth."
      />
    </>
  );
}

function SiteAccess({ siteKey }: { siteKey: number }) {
  const broken = usePaged<{ drive_key: number; library: string; unique_objects: number; deepest: number }>("access.broken", { siteKey });
  return (
    <>
      <WhoGrid siteKey={siteKey} />
      {broken.rows.length ? (
        <GroupBox label="Broken inheritance in this site">
          <table className="tbl">
            <thead>
              <tr>
                <th>Library</th>
                <th className="num">Items with unique permissions</th>
                <th className="num">Deepest level</th>
              </tr>
            </thead>
            <tbody>
              {broken.rows.map((b) => (
                <tr key={b.drive_key}>
                  <td>{b.library}</td>
                  <td className="num">{num(b.unique_objects)}</td>
                  <td className="num">{num(b.deepest)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </GroupBox>
      ) : null}
    </>
  );
}
