import { ChangeBars, ColumnChart } from "../kit/charts.tsx";
import { Bars, ErrorPanel, GroupBox, Loading } from "../kit/controls.tsx";
import { Icon } from "../kit/Icon.tsx";
import { useOp } from "../lib/api.ts";
import { useStatus } from "../lib/app.tsx";
import { AGE_LABEL, AGE_SHORT, bytes, compact, dateTime, duration, num, pct, signedBytes, siteIcon, typeLabel } from "../lib/format.ts";
import { href, navigate } from "../lib/router.ts";
import { Kpi, More, PageHead } from "./common.tsx";
import { StorageTrend } from "./StorageTrend.tsx";

interface OverviewData {
  sites: number;
  onedrives: number;
  subsites: number;
  storage_used: number;
  files: number;
  folders: number;
  file_bytes: number;
  stale_bytes: number;
  stale_files: number;
  anyone_links: number;
  org_links: number;
  ownerless_sites: number;
  external_users: number;
  unique_perm_objects: number;
  stale_pct: number;
  topSites: { site_key: number; title: string; kind: string; storage_used: number; file_count: number }[];
  fileTypes: { ext: string | null; files: number; bytes: number }[];
  age: { id: string; files: number; bytes: number }[];
}
interface SiteRow {
  site_key: number;
  title: string;
  kind: string;
  anyone_links: number;
  org_links: number;
  external_principals: number;
  scan_status: string;
}
interface Status {
  snapshot: { depth: string[] } | null;
  lastScans: { scanId: string; status: string; mode: string; depth: string[]; startedAt?: string; finishedAt?: string; items?: number }[];
}
interface ScanDetail {
  status: string;
  mode: string;
  depth: string[];
  startedAt?: string;
  finishedAt?: string;
  stats?: { durationSeconds: number; throttledSeconds: number; errors: number; items: number; sitesLocked?: number; sitesAccessDenied: number };
}

export function Overview() {
  const ov = useOp<OverviewData>("overview.get");
  const st = useOp<Status>("status.get");
  const exposure = useOp<{ items: SiteRow[] }>("sites.list", { sort: "anyone", limit: 6 });
  const growth = useOp<{ to?: string; items: { site_key: number; title: string; delta_bytes: number }[] }>("sites.growth", { order: "movement", limit: 8 });
  const movers = (growth.data?.items ?? []).filter((x) => x.delta_bytes);
  const last = st.data?.lastScans?.[0];
  const scan = useOp<ScanDetail>("scans.get", { scanId: last?.scanId }, { enabled: !!last });
  const perms = st.data?.snapshot?.depth.includes("permissions");
  useStatus(ov.data ? `${num(ov.data.sites)} sites · ${compact(ov.data.files)} files` : "");

  if (ov.error) return <ErrorPanel error={ov.error} />;
  if (!ov.data) return st.data && !st.data.snapshot ? <NoScan /> : <Loading />;
  const d = ov.data;
  const ftTotal = d.fileTypes.reduce((a, f) => a + f.bytes, 0);
  const ftTop = d.fileTypes.slice(0, 7);
  const other = ftTotal - ftTop.reduce((a, f) => a + f.bytes, 0);

  return (
    <>
      <PageHead icon="computer" title="Overview" />
      <div className="kpis">
        <Kpi icon="drive" label="Storage" value={bytes(d.storage_used)} sub={`${bytes(d.file_bytes)} in current files`} onClick={() => navigate(href("/sites", { sort: "storage" }))} />
        <Kpi icon="globe" label="Sites" value={num(d.sites)} sub={`${num(d.onedrives)} OneDrive · ${d.subsites ? `${num(d.subsites)} subsites · ` : ""}${num(d.ownerless_sites)} no owner`} onClick={() => navigate("/sites")} />
        <Kpi icon="doc" label="Files" value={compact(d.files)} sub={`${compact(d.folders)} folders`} onClick={() => navigate("/reports/filetypes")} />
        <Kpi icon="link" label="Anyone links" value={perms ? num(d.anyone_links) : "—"} sub={perms ? `${num(d.org_links)} org-wide links` : "No permissions scan yet"} alert={!!perms && d.anyone_links > 0} onClick={() => navigate(href("/access", { tab: "links", scope: "anonymous" }))} />
        <Kpi icon="person" label="External users" value={perms ? num(d.external_users) : "—"} sub={perms ? "with access to something" : "No permissions scan yet"} onClick={() => navigate(href("/access", { tab: "external" }))} />
        <Kpi icon="warn" label="Stale files" value={pct(d.stale_pct)} sub={`${bytes(d.stale_bytes)} untouched for 3+ years`} onClick={() => navigate("/reports/stale")} />
      </div>

      <div className="cards">
        <GroupBox label="Total storage at each scan">
          <StorageTrend />
        </GroupBox>

        <GroupBox label="Files by last modified">
          <ColumnChart label="Storage by when files were last modified" data={d.age.map((a) => ({ key: a.id, label: AGE_SHORT[a.id] ?? a.id, value: a.bytes, text: bytes(a.bytes), tip: [AGE_LABEL[a.id] ?? a.id, `${bytes(a.bytes)} in ${num(a.files)} files`], onClick: () => navigate(href("/reports/largest", { age: a.id })) }))} />
        </GroupBox>

        <GroupBox label="Top sites by storage">
          <Bars rows={d.topSites.map((s) => ({ key: s.site_key, label: <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}><Icon name={siteIcon(s.kind)} />{s.title}</span>, value: s.storage_used, text: bytes(s.storage_used), onClick: () => navigate(`/sites/${s.site_key}`) }))} />
          <div style={{ textAlign: "right", marginTop: 6 }}>
            <More onClick={() => navigate("/sites")}>All sites…</More>
          </div>
        </GroupBox>

        <GroupBox label="Storage by file type">
          <Bars alt rows={[...ftTop.map((f) => ({ key: f.ext ?? "(none)", label: typeLabel(f.ext), value: f.bytes, text: bytes(f.bytes), onClick: () => navigate(href("/reports/largest", { ext: f.ext ?? "(none)" })) })), ...(other > 0 ? [{ key: "_other", label: "Everything else", value: other, text: bytes(other) }] : [])]} />
          <div style={{ textAlign: "right", marginTop: 6 }}>
            <More onClick={() => navigate("/reports/filetypes")}>File types report…</More>
          </div>
        </GroupBox>

        <GroupBox label="Biggest storage changes since the scan before">
          {movers.length ? (
            <ChangeBars rows={movers.map((s) => ({ key: s.site_key, label: s.title, value: s.delta_bytes, text: signedBytes(s.delta_bytes), onClick: () => navigate(`/sites/${s.site_key}`) }))} />
          ) : (
            <div className="dim">{growth.data?.to ? "No site changed size." : "This appears after the second scan."}</div>
          )}
          {growth.data?.to ? (
            <div style={{ textAlign: "right", marginTop: 6 }}>
              <More onClick={() => navigate(`/scans/${growth.data!.to}`)}>Everything that changed…</More>
            </div>
          ) : null}
        </GroupBox>

        <GroupBox label="Exposure: most Anyone links">
          {perms ? (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Site</th>
                  <th className="num">Anyone</th>
                  <th className="num">Org</th>
                  <th className="num">External</th>
                </tr>
              </thead>
              <tbody>
                {(exposure.data?.items ?? []).map((s) => (
                  <tr key={s.site_key} className="link" onClick={() => navigate(href(`/sites/${s.site_key}`, { tab: "sharing" }))}>
                    <td>
                      <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                        <Icon name={siteIcon(s.kind, s.scan_status)} /> {s.title}
                      </span>
                    </td>
                    <td className="num">{num(s.anyone_links)}</td>
                    <td className="num">{num(s.org_links)}</td>
                    <td className="num">{num(s.external_principals)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="dim">Run a scan with Permissions depth to see sharing exposure.</div>
          )}
          <div style={{ textAlign: "right", marginTop: 6 }}>
            <More onClick={() => navigate("/access")}>Access &amp; sharing…</More>
          </div>
        </GroupBox>

        <GroupBox label="Last scan">
          {last ? (
            <div className="kv">
              <span>Status</span>
              <b>{scan.data?.status ?? last.status}</b>
              <span>Started</span>
              <span>{dateTime(last.startedAt)}</span>
              <span>Mode</span>
              <span>
                {last.mode} · {last.depth.filter((x) => x !== "structure").join(", ") || "structure"}
              </span>
              <span>Duration</span>
              <span>{duration(scan.data?.stats?.durationSeconds)}</span>
              <span>Items</span>
              <span>{num(scan.data?.stats?.items ?? last.items)}</span>
              <span>Throttled</span>
              <span>{duration(scan.data?.stats?.throttledSeconds)}</span>
              <span>Errors</span>
              <span>{num(scan.data?.stats?.errors)}</span>
              <span>Locked sites</span>
              <span>{num(scan.data?.stats?.sitesLocked ?? 0)}</span>
            </div>
          ) : (
            <div className="dim">No scans yet.</div>
          )}
          <div style={{ textAlign: "right", marginTop: 6 }}>
            <More onClick={() => navigate("/scans")}>All scans…</More>
          </div>
        </GroupBox>
      </div>
    </>
  );
}

function NoScan() {
  return (
    <div className="center-fill">
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, color: "#000" }}>
        <Icon name="scan" size={48} />
        <b>No data yet</b>
        <span>Run a scan to see storage and sharing across your tenant.</span>
        <More onClick={() => navigate("/scans")}>Go to Scans…</More>
      </div>
    </div>
  );
}
