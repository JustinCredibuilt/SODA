import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, ErrorPanel } from "../kit/controls.tsx";
import { Grid, type Column } from "../kit/Grid.tsx";
import { Icon, type IconName } from "../kit/Icon.tsx";
import { useOp, usePaged } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { ago, bytes, date, num, siteIcon } from "../lib/format.ts";
import { setParams, useRoute } from "../lib/router.ts";
import { PageHead, ShareScope } from "./common.tsx";
import { SplitPane } from "../kit/panes.tsx";

interface ItemRow {
  item_key: number;
  drive_key: number;
  site_key: number;
  parent_key: number | null;
  name: string;
  is_folder: boolean;
  path: string;
  size: number;
  total_files: number | null;
  modified_at: string | null;
  modified_by_name: string | null;
  has_unique_perms: boolean;
  share_scope: number;
}
interface Library {
  drive_key: number;
  name: string;
  root_key: number;
  file_bytes: number;
  file_count: number;
}
interface SiteLite {
  site_key: number;
  title: string;
  kind: string;
  scan_status: string;
  storage_used: number;
  file_count: number;
}

/** Explorer screen: all sites in the tree. */
export function Explorer() {
  return (
    <>
      <PageHead icon="folderOpen" title="Explorer" />
      <ExplorerPane />
    </>
  );
}

/**
 * Tree + contents. Rooted at the whole tenant, or at one site when `siteKey` is given (site detail → Content).
 * Location lives in the URL: ?site=&drive=&folder=
 */
export function ExplorerPane({ siteKey, libraries }: { siteKey?: number; libraries?: Library[] }) {
  const r = useRoute();
  const site = siteKey ?? (r.params.get("site") ? Number(r.params.get("site")) : undefined);
  const drive = r.params.get("drive") ? Number(r.params.get("drive")) : undefined;
  const folder = r.params.get("folder") ? Number(r.params.get("folder")) : undefined;
  const go = (loc: { site?: number; drive?: number; folder?: number }) => setParams({ site: siteKey ? undefined : loc.site, drive: loc.drive, folder: loc.folder }, { replace: false });

  return (
    <SplitPane
      id="explorer-tree"
      initial={260}
      min={140}
      max={720}
      minHeight={280}
      left={
      <div className="tree" style={{ flex: 1 }} role="tree">
        <ul>
          {siteKey ? (
            (libraries ?? []).map((l) => <LibraryNode key={l.drive_key} lib={l} siteKey={siteKey} cur={{ drive, folder }} go={go} />)
          ) : (
            <li>
              <Node icon="computer" label="All sites" sel={!site} onSelect={() => go({})} open />
              <SitesNodes cur={{ site, drive, folder }} go={go} />
            </li>
          )}
        </ul>
      </div>
      }
      right={folder ? <FolderView folder={folder} go={go} /> : site ? <SiteLibraries siteKey={site} go={go} /> : <AllSites go={go} />}
    />
  );
}

type Go = (loc: { site?: number; drive?: number; folder?: number }) => void;
type Cur = { site?: number; drive?: number; folder?: number };

function Node({ icon, label, extra, sel, onSelect, open, onToggle, leaf }: { icon: IconName; label: ReactNode; extra?: ReactNode; sel?: boolean; onSelect: () => void; open?: boolean; onToggle?: () => void; leaf?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sel) ref.current?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  return (
    <div ref={ref} className={`node${sel ? " sel" : ""}`} role="treeitem" aria-selected={sel} aria-expanded={leaf ? undefined : open} onClick={onSelect} onDoubleClick={onToggle}>
      {onToggle && !leaf ? (
        <span
          className={`tw${open ? "" : " closed"}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        />
      ) : (
        <span className="nobox" />
      )}
      <Icon name={icon} />
      <span className="txt">{label}</span>
      {extra ? <span className="dim">{extra}</span> : null}
    </div>
  );
}

function SitesNodes({ cur, go }: { cur: Cur; go: Go }) {
  const q = usePaged<SiteLite>("sites.list", { sort: "title" }, { limit: 500 });
  return (
    <ul>
      {q.rows.map((s) => (
        <SiteNode key={s.site_key} s={s} cur={cur} go={go} />
      ))}
      {q.hasNextPage ? (
        <li>
          <Node icon="globe" label={<span className="link-btn">More sites…</span>} onSelect={() => void q.fetchNextPage()} leaf />
        </li>
      ) : null}
      {q.isFetching && !q.rows.length ? (
        <li>
          <Node icon="scan" label="Loading…" onSelect={() => undefined} leaf />
        </li>
      ) : null}
    </ul>
  );
}

function SiteNode({ s, cur, go }: { s: SiteLite; cur: Cur; go: Go }) {
  const [open, setOpen] = useState(cur.site === s.site_key);
  const q = useOp<{ libraries: Library[] }>("sites.get", { siteKey: s.site_key }, { enabled: open });
  return (
    <li>
      <Node icon={siteIcon(s.kind, s.scan_status)} label={s.title} extra={bytes(s.storage_used)} sel={cur.site === s.site_key && !cur.folder} onSelect={() => go({ site: s.site_key })} open={open} onToggle={() => setOpen(!open)} leaf={s.scan_status === "locked" || s.scan_status === "access_denied"} />
      {open && q.data ? (
        <ul>
          {q.data.libraries.map((l) => (
            <LibraryNode key={l.drive_key} lib={l} siteKey={s.site_key} cur={cur} go={go} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function LibraryNode({ lib, siteKey, cur, go }: { lib: Library; siteKey: number; cur: Cur; go: Go }) {
  const [open, setOpen] = useState(cur.drive === lib.drive_key);
  return (
    <li>
      <Node icon="drive" label={lib.name} extra={bytes(lib.file_bytes)} sel={cur.folder === lib.root_key} onSelect={() => go({ site: siteKey, drive: lib.drive_key, folder: lib.root_key })} open={open} onToggle={() => setOpen(!open)} />
      {open ? <FolderNodes parentKey={lib.root_key} siteKey={siteKey} driveKey={lib.drive_key} cur={cur} go={go} /> : null}
    </li>
  );
}

function FolderNodes({ parentKey, siteKey, driveKey, cur, go }: { parentKey: number; siteKey: number; driveKey: number; cur: Cur; go: Go }) {
  const q = usePaged<ItemRow>("items.children", { parentKey, foldersOnly: true }, { limit: 500 });
  if (!q.rows.length) return null;
  return (
    <ul>
      {q.rows.map((f) => (
        <FolderNode key={f.item_key} f={f} siteKey={siteKey} driveKey={driveKey} cur={cur} go={go} />
      ))}
      {q.hasNextPage ? (
        <li>
          <Node icon="folder" label={<span className="link-btn">More folders…</span>} onSelect={() => void q.fetchNextPage()} leaf />
        </li>
      ) : null}
    </ul>
  );
}

function FolderNode({ f, siteKey, driveKey, cur, go }: { f: ItemRow; siteKey: number; driveKey: number; cur: Cur; go: Go }) {
  const [open, setOpen] = useState(false);
  const sel = cur.folder === f.item_key;
  return (
    <li>
      <Node
        icon={sel || open ? "folderOpen" : "folder"}
        label={
          <>
            {f.name}
            {f.has_unique_perms ? <span title="Unique permissions" style={{ verticalAlign: "middle", marginLeft: 3 }}><Icon name="key" /></span> : null}
          </>
        }
        extra={bytes(f.size)}
        sel={sel}
        onSelect={() => go({ site: siteKey, drive: driveKey, folder: f.item_key })}
        open={open}
        onToggle={() => setOpen(!open)}
      />
      {open ? <FolderNodes parentKey={f.item_key} siteKey={siteKey} driveKey={driveKey} cur={cur} go={go} /> : null}
    </li>
  );
}

// ---------- right-hand panes ----------

function AllSites({ go }: { go: Go }) {
  const [sort, setSort] = useState<{ sort: string; dir?: "asc" | "desc" }>({ sort: "storage" });
  const q = usePaged<SiteLite>("sites.list", sort);
  const [sel, setSel] = useState<number | null>(null);
  useStatus(q.total != null ? `${num(q.total)} site(s)` : "");
  useExport("sites.list", sort);
  const max = Math.max(1, ...q.rows.map((s) => s.storage_used ?? 0));
  return (
    <Grid
      columns={[
        { key: "title", label: "Name", width: 260, sort: "title" },
        { key: "size", label: "Size", width: 170, num: true, sort: "storage", render: (s) => <SizeCell size={s.storage_used} max={max} /> },
        { key: "files", label: "Files", width: 80, num: true, sort: "files", render: (s) => num(s.file_count) },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      id="explorer-sites"
      sort={sort.sort}
      dir={sort.dir}
      onSort={(k, d) => setSort({ sort: k, dir: d })}
      rows={q.rows}
      rowKey={(s) => s.site_key}
      icon={(s) => siteIcon(s.kind, s.scan_status)}
      selected={sel}
      onSelect={(s) => setSel(s.site_key)}
      onOpen={(s) => go({ site: s.site_key })}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
    />
  );
}

function SiteLibraries({ siteKey, go }: { siteKey: number; go: Go }) {
  const q = useOp<{ site: { title: string }; libraries: Library[] }>("sites.get", { siteKey });
  const [sel, setSel] = useState<number | null>(null);
  useStatus(q.data ? `${q.data.libraries.length} libraries in ${q.data.site.title}` : "");
  useExport(null);
  const libs = q.data?.libraries ?? [];
  const max = Math.max(1, ...libs.map((l) => l.file_bytes));
  if (q.error) return <ErrorPanel error={q.error} />;
  return (
    <Grid
      columns={[
        { key: "name", label: "Name", width: 260 },
        { key: "size", label: "Size", width: 170, num: true, sortValue: (l) => l.file_bytes, render: (l) => <SizeCell size={l.file_bytes} max={max} /> },
        { key: "files", label: "Files", width: 80, num: true, sortValue: (l) => l.file_count, render: (l) => num(l.file_count) },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      id="explorer-libraries"
      rows={libs}
      rowKey={(l) => l.drive_key}
      icon={() => "drive"}
      selected={sel}
      onSelect={(l) => setSel(l.drive_key)}
      onOpen={(l) => go({ site: siteKey, drive: l.drive_key, folder: l.root_key })}
      loading={q.isFetching}
      empty="This site has no libraries the scanner could read."
    />
  );
}

interface FolderInfo {
  item: ItemRow & { site_title: string; library: string; library_url: string; site_url: string };
}

function FolderView({ folder, go }: { folder: number; go: Go }) {
  const r = useRoute();
  const sort = r.params.get("sort") ?? "size";
  const dir = (r.params.get("dir") as "asc" | "desc" | null) ?? undefined;
  const { openProps } = useApp();
  const info = useOp<FolderInfo>("items.get", { itemKey: folder });
  const q = usePaged<ItemRow>("items.children", { parentKey: folder, sort, dir });
  const [sel, setSel] = useState<number | null>(null);
  const it = info.data?.item;
  useStatus(it ? `${num(q.rows.length)}${q.hasNextPage ? "+" : ""} object(s) · ${bytes(it.size)} · ${num(it.total_files)} files below` : "");
  useExport("items.children", { parentKey: folder, sort, dir });
  const max = Math.max(1, ...q.rows.map((x) => x.size));
  const selected = q.rows.find((x) => x.item_key === sel);
  const up = () => it?.parent_key && go({ site: it.site_key, drive: it.drive_key, folder: it.parent_key });

  const cols: Column<ItemRow>[] = [
    { key: "name", label: "Name", width: 260, sort: "name" },
    { key: "size", label: "Size", width: 170, num: true, sort: "size", render: (x) => <SizeCell size={x.size} max={max} /> },
    { key: "total_files", label: "Files", width: 70, num: true, sort: "files", render: (x) => (x.is_folder ? num(x.total_files) : "") },
    { key: "modified_at", label: "Modified", width: 90, sort: "modified", render: (x) => date(x.modified_at) },
    { key: "modified_by_name", label: "Modified by", width: 130, sort: "modifiedBy" },
    { key: "perms", label: "Perms", width: 50, sort: "perms", render: (x) => (x.has_unique_perms ? <span title="Unique permissions"><Icon name="key" /></span> : "") },
    { key: "share", label: "Sharing", width: 70, sort: "sharing", render: (x) => <ShareScope v={x.share_scope} /> },
    { key: "pad", label: "", fill: true, render: () => "" },
  ];

  return (
    <>
      <div className="toolbar" style={{ padding: 0 }}>
        <Button small icon="up" disabled={!it?.parent_key} onClick={up}>
          Up
        </Button>
        <Button small icon="info" disabled={!selected} onClick={() => selected && openProps({ type: "item", key: selected.item_key, title: selected.name })}>
          Properties
        </Button>
        <div className="sunken-panel selectable" style={{ flex: 1, height: 21, padding: "3px 4px", overflow: "hidden", whiteSpace: "nowrap" }}>
          {it ? `${it.site_title} › ${it.library}${it.path && it.path !== "/" ? it.path.replaceAll("/", " › ") : ""}` : "…"}
        </div>
        {it ? (
          <Button small icon="globe" onClick={() => window.open(it.path && it.parent_key ? `${it.library_url}${encodeURI(it.path)}` : it.library_url, "_blank", "noopener")}>
            Open
          </Button>
        ) : null}
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        columns={cols}
        rows={q.rows}
        rowKey={(x) => x.item_key}
        icon={(x) => (x.is_folder ? "folder" : "doc")}
        selected={sel}
        onSelect={(x) => setSel(x.item_key)}
        onOpen={(x) => (x.is_folder ? go({ site: x.site_key, drive: x.drive_key, folder: x.item_key }) : openProps({ type: "item", key: x.item_key, title: x.name }))}
        id="explorer"
        sort={sort}
        dir={dir}
        onSort={(k, d) => setParams({ sort: k, dir: d })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="This folder is empty."
      />
      {it ? <div className="dim">Last change {ago(it.modified_at)} · {it.has_unique_perms ? "unique permissions at this folder" : "inherits permissions"}</div> : null}
    </>
  );
}

function SizeCell({ size, max }: { size: number; max: number }) {
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 6, width: "100%" }}>
      <span style={{ width: 62, textAlign: "right", flex: "none" }}>{bytes(size)}</span>
      <span className="minibar">
        <div style={{ width: `calc(${(100 * size) / Math.max(1, max)}% - 2px)` }} />
      </span>
    </span>
  );
}
