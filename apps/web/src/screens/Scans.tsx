import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Check, Dialog, ErrorPanel, GroupBox, Loading, MessageBox, Progress, Radio, Tabs } from "../kit/controls.tsx";
import { ContextMenu } from "../kit/panes.tsx";
import { Grid } from "../kit/Grid.tsx";
import { Icon, type IconName } from "../kit/Icon.tsx";
import { call, useOp, usePaged } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { dateTime, duration, num, compact } from "../lib/format.ts";
import { navigate, setParams, useRoute } from "../lib/router.ts";
import { Kpi, More, PageHead } from "./common.tsx";
import { ChangeGraphs, ChangeLog, DiffGate, useDiff } from "./ScanChanges.tsx";

interface ScanRow {
  scanId: string;
  status: string;
  trigger: string;
  requestedBy: string;
  depth: string;
  mode: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt?: string;
  items?: number;
  errors?: number;
  changes?: { added: number; modified: number; deleted: number; other: number };
}
interface Progress {
  phase: string;
  sitesDone: number;
  sitesTotal: number;
  drivesDone: number;
  drivesTotal: number;
  items: number;
  itemsPerSecond: number;
  throttledSeconds: number;
  errors: number;
}
interface ScanDetail {
  scanId: string;
  status: string;
  trigger: string;
  requestedBy: string;
  depth: string[];
  mode: string;
  scope: { kind: string };
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  authMode?: string;
  authIdentity?: string;
  progress?: Progress;
  stats?: Record<string, number>;
  error?: string;
  snapshotPublished?: boolean;
}

const statusIcon = (s: string): IconName => (s === "completed" ? "info" : s === "failed" ? "error" : s === "running" || s === "queued" ? "scan" : "warn");

export function Scans() {
  const r = useRoute();
  if (r.parts[1]) return <ScanView key={r.parts[1]} scanId={r.parts[1]} />;
  return <ScanList />;
}

function ScanList() {
  const { isAdmin, newScan, message } = useApp();
  const qc = useQueryClient();
  const q = usePaged<ScanRow>("scans.list", {}, { limit: 50 });
  const [sel, setSel] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: ScanRow; x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState<ScanRow | null>(null);
  useStatus(`${num(q.rows.length)}${q.hasNextPage ? "+" : ""} scan(s)`);
  useExport("scans.list", {});
  const running = q.rows.some((s) => s.status === "running" || s.status === "queued");
  const selected = q.rows.find((s) => s.scanId === sel) ?? null;
  const canDelete = (s: ScanRow | null): boolean => !!s && isAdmin && s.status === "queued";
  const askDelete = (s: ScanRow | null) => {
    if (s && canDelete(s)) setConfirm(s);
    else if (s && isAdmin) message({ title: "Delete scan", icon: "info", text: `Only queued scans can be deleted. This one is ${s.status}.` });
  };
  const doDelete = async (s: ScanRow) => {
    setConfirm(null);
    try {
      await call("scans.delete", {}, { scanId: s.scanId });
      setSel(null);
      await qc.invalidateQueries({ queryKey: ["scans.list"] });
      void qc.invalidateQueries({ queryKey: ["status.get"] });
    } catch (e) {
      message({ title: "Delete scan", icon: "error", text: e instanceof Error ? e.message : String(e) });
    }
  };
  return (
    <>
      <PageHead icon="scan" title="Scans">
        {running ? <span className="pill warn">A scan is queued or running</span> : null}
        {isAdmin ? (
          <>
            <Button icon="error" disabled={!canDelete(selected)} onClick={() => askDelete(selected)} title="Delete the selected queued scan (Del)">
              Delete
            </Button>
            <Button icon="scan" onClick={newScan}>
              New scan…
            </Button>
          </>
        ) : null}
      </PageHead>
      <Grid
        id="scans"
        columns={[
          { key: "startedAt", label: "Started", width: 140, sortValue: (s) => s.startedAt ?? s.createdAt, render: (s) => (s.startedAt ? dateTime(s.startedAt) : <span title="Requested; not started yet">{dateTime(s.createdAt)}</span>) },
          { key: "status", label: "Status", width: 85 },
          { key: "mode", label: "Mode", width: 85 },
          { key: "depth", label: "Depth", width: 190, render: (s) => s.depth.split(",").filter((d) => d !== "structure").join(", ") || "structure" },
          { key: "dur", label: "Duration", width: 70, num: true, sortValue: (s) => (s.startedAt && s.finishedAt ? Date.parse(s.finishedAt) - Date.parse(s.startedAt) : null), render: (s) => (s.startedAt && s.finishedAt ? duration((Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 1000) : "") },
          { key: "items", label: "Items", width: 80, num: true, render: (s) => compact(s.items) },
          {
            key: "changes",
            label: "Files changed",
            width: 150,
            title: "Files added, modified and deleted since the scan before",
            sortValue: (s) => (s.changes ? s.changes.added + s.changes.modified + s.changes.deleted : null),
            render: (s) =>
              s.changes ? (
                <span style={{ display: "inline-flex", gap: 8 }}>
                  <span className="chg add" style={{ width: "auto" }}>+{compact(s.changes.added)}</span>
                  <span className="chg mod" style={{ width: "auto" }}>~{compact(s.changes.modified)}</span>
                  <span className="chg del" style={{ width: "auto" }}>−{compact(s.changes.deleted)}</span>
                </span>
              ) : (
                ""
              ),
          },
          { key: "errors", label: "Errors", width: 55, num: true },
          { key: "trigger", label: "Trigger", width: 80 },
          { key: "requestedBy", label: "By", fill: true },
        ]}
        rows={q.rows}
        rowKey={(s) => s.scanId}
        icon={(s) => statusIcon(s.status)}
        selected={sel}
        onSelect={(s) => setSel(s.scanId)}
        onOpen={(s) => navigate(`/scans/${s.scanId}`)}
        onDeleteKey={askDelete}
        onContextMenu={(row, at) => setMenu({ row, ...at })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="No scans yet."
      />
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Open", bold: true, icon: statusIcon(menu.row.status), onClick: () => navigate(`/scans/${menu.row.scanId}`) },
            ...(isAdmin ? [{ label: "", sep: true }, { label: "Delete", icon: "error" as const, disabled: !canDelete(menu.row), onClick: () => askDelete(menu.row) }] : []),
            { label: "", sep: true },
            { label: "Refresh", icon: "refresh", onClick: () => void qc.invalidateQueries({ queryKey: ["scans.list"] }) },
          ]}
        />
      ) : null}
      {confirm ? (
        <MessageBox
          title="Confirm Scan Delete"
          icon="warn"
          text={
            <>
              Are you sure you want to delete the queued scan requested by <b>{confirm.requestedBy}</b> on {dateTime(confirm.createdAt)}?
              <div className="dim" style={{ marginTop: 6 }}>
                {confirm.mode}, {confirm.depth.split(",").filter((d) => d !== "structure").join(", ") || "structure"}. The scanner will skip it.
              </div>
            </>
          }
          onClose={() => setConfirm(null)}
          buttons={[
            { label: "Yes", primary: true, onClick: () => void doDelete(confirm) },
            { label: "No", onClick: () => setConfirm(null) },
          ]}
        />
      ) : null}
    </>
  );
}

function ScanView({ scanId }: { scanId: string }) {
  const [poll, setPoll] = useState(true);
  const q = useOp<ScanDetail>("scans.get", { scanId }, { refetchInterval: poll ? 3000 : false });
  const s = q.data;
  const live = s?.status === "running" || s?.status === "queued";
  const qc = useQueryClient();
  const wasLive = useRef(false);
  useEffect(() => {
    if (!s) return;
    if (live) wasLive.current = true;
    else if (wasLive.current) {
      // The scan just finished: refresh everything that reads the snapshot.
      wasLive.current = false;
      void qc.invalidateQueries({ predicate: (x) => x.queryKey[0] !== "scans.get" });
    }
    setPoll(live);
  }, [s, live, qc]);
  const r = useRoute();
  const done = s?.status === "completed";
  const tab = done ? (r.params.get("tab") ?? "changes") : "details";
  const diff = useDiff(scanId, done);
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!s) return <Loading />;
  return (
    <>
      <div className="dim">
        <More onClick={() => navigate("/scans")}>Scans</More> › {dateTime(s.startedAt ?? s.createdAt)}
      </div>
      <PageHead icon={statusIcon(s.status)} title={live ? (s.status === "queued" ? "Scan queued" : "Scan running") : `Scan ${s.status}`} sub={`${s.mode} · ${s.depth.join(", ")} · ${s.scope.kind}`} />
      {done ? (
        <Tabs
          tabs={[
            { id: "changes", label: "What changed", icon: "refresh" },
            { id: "graphs", label: "Graphs", icon: "chart" },
            { id: "details", label: "Scan details", icon: "info" },
          ]}
          value={tab}
          onChange={(t) => setParams({ tab: t === "changes" ? undefined : t })}
          bodyStyle={tab === "changes" ? undefined : { overflow: "auto" }}
        >
          {tab === "changes" ? <DiffGate q={diff}>{(d) => <ChangeLog scanId={scanId} diff={d} />}</DiffGate> : null}
          {tab === "graphs" ? <DiffGate q={diff}>{(d) => <ChangeGraphs diff={d} />}</DiffGate> : null}
          {tab === "details" ? <ScanDetails s={s} live={false} /> : null}
        </Tabs>
      ) : (
        <ScanDetails s={s} live={live} />
      )}
    </>
  );
}

function ScanDetails({ s, live }: { s: ScanDetail; live: boolean }) {
  useStatus(`Scan ${s.scanId} · ${s.status}`);
  useExport(null);
  const p = s.progress;
  const pctDone = p && p.sitesTotal ? (100 * p.sitesDone) / p.sitesTotal : s.status === "completed" ? 100 : 0;
  return (
    <>
      {s.status === "queued" ? <div className="banner-warn">Waiting for the scanner to pick this up. In Azure that usually takes under a minute.</div> : null}
      {s.error ? <ErrorPanel error={s.error} /> : null}
      <GroupBox label={live ? `${p?.phase ?? "starting"}…` : "Progress"}>
        <Progress value={pctDone} />
        <div style={{ marginTop: 6 }}>
          {num(p?.sitesDone)} of {num(p?.sitesTotal)} sites · {num(p?.drivesDone)} of {num(p?.drivesTotal)} libraries · {num(p?.items)} items received
        </div>
      </GroupBox>
      <div className="kpis">
        <Kpi icon="scan" label="Items / second" value={num(p?.itemsPerSecond)} />
        <Kpi icon="refresh" label="Throttled" value={duration(p?.throttledSeconds ?? s.stats?.throttledSeconds)} sub="waiting on Microsoft 365" />
        <Kpi icon="error" label="Errors" value={num(p?.errors ?? s.stats?.errors)} alert={(p?.errors ?? 0) > 0} />
        <Kpi icon="doc" label="Items in snapshot" value={compact(s.stats?.items)} sub={s.snapshotPublished ? "published" : live ? "not yet" : "not published"} />
      </div>
      <GroupBox label="Details">
        <div className="kv selectable">
          <span>Scan ID</span>
          <span>{s.scanId}</span>
          <span>Requested by</span>
          <span>
            {s.requestedBy} ({s.trigger})
          </span>
          <span>Scanned as</span>
          <span>{s.authIdentity ?? "—"}</span>
          <span>Started</span>
          <span>{dateTime(s.startedAt)}</span>
          <span>Finished</span>
          <span>{dateTime(s.finishedAt)}</span>
          {s.stats ? (
            <>
              <span>Sites</span>
              <span>
                {num(s.stats.sites)} ({num(s.stats.sitesLocked ?? 0)} locked, {num(s.stats.sitesAccessDenied)} no access)
              </span>
              <span>Files</span>
              <span>{num(s.stats.files)}</span>
              <span>API calls</span>
              <span>{num(s.stats.apiCalls)}</span>
            </>
          ) : null}
        </div>
      </GroupBox>
    </>
  );
}

export function NewScanDialog({ onClose }: { onClose: () => void }) {
  const { message } = useApp();
  const qc = useQueryClient();
  const [depth, setDepth] = useState<Set<string>>(new Set(["content"]));
  const [mode, setMode] = useState<"incremental" | "full">("incremental");
  const [scope, setScope] = useState<"all" | "sharepoint" | "onedrive">("all");
  const [busy, setBusy] = useState(false);
  const flip = (d: string) =>
    setDepth((s) => {
      const n = new Set(s);
      if (n.has(d)) n.delete(d);
      else n.add(d);
      return n;
    });
  const start = async () => {
    setBusy(true);
    try {
      const r = await call<{ scanId: string }>("scans.request", {}, { depth: ["structure", ...depth], mode, scope });
      void qc.invalidateQueries({ queryKey: ["scans.list"] });
      void qc.invalidateQueries({ queryKey: ["status.get"] });
      onClose();
      navigate(`/scans/${r.scanId}`);
    } catch (e) {
      message({ title: "New scan", icon: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="New scan" icon="scan" onClose={onClose} width={400}>
      <div style={{ display: "flex", gap: 12 }}>
        <Icon name="scan" size={32} />
        <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
          <GroupBox label="What to read">
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <Check label="Structure (sites and libraries)" checked disabled />
              <Check label="Content (files and folders)" checked={depth.has("content")} onChange={() => flip("content")} />
              <Check label="Permissions and sharing links" checked={depth.has("permissions")} onChange={() => flip("permissions")} />
            </div>
          </GroupBox>
          <GroupBox label="Mode">
            <div style={{ display: "flex", gap: 16 }}>
              <Radio name="mode" label="Changes only" checked={mode === "incremental"} onChange={() => setMode("incremental")} />
              <Radio name="mode" label="Full rescan" checked={mode === "full"} onChange={() => setMode("full")} />
            </div>
          </GroupBox>
          <GroupBox label="Sites">
            <div style={{ display: "flex", gap: 16 }}>
              <Radio name="scope" label="All" checked={scope === "all"} onChange={() => setScope("all")} />
              <Radio name="scope" label="SharePoint" checked={scope === "sharepoint"} onChange={() => setScope("sharepoint")} />
              <Radio name="scope" label="OneDrive" checked={scope === "onedrive"} onChange={() => setScope("onedrive")} />
            </div>
          </GroupBox>
        </div>
      </div>
      <div className="dlg-buttons">
        <Button primary onClick={start} disabled={busy}>
          Start
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
