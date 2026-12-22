import { useState } from "react";
import { ErrorPanel, Tabs } from "../kit/controls.tsx";
import { Grid, type Column } from "../kit/Grid.tsx";
import { useOp, usePaged } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { ago, compact, date, num, SCOPE_LABEL, bytes } from "../lib/format.ts";
import { href, navigate, setParams, useRoute } from "../lib/router.ts";
import { Chip, Kpi, PageHead } from "./common.tsx";

interface LinkRow {
  link_key: number;
  scope: string;
  link_type: string;
  name: string;
  item_key: number | null;
  path: string;
  site_key: number;
  site_title: string;
  created_by: string | null;
  created_at: string | null;
  expires_at: string | null;
  has_password: boolean;
  recipient_count: number | null;
}

export function Access() {
  const r = useRoute();
  const tab = r.params.get("tab") ?? "links";
  const ov = useOp<{ anyone_links: number; org_links: number; external_users: number; unique_perm_objects: number }>("overview.get");
  const st = useOp<{ snapshot: { depth: string[] } | null }>("status.get");
  const noPerms = st.data?.snapshot && !st.data.snapshot.depth.includes("permissions");
  return (
    <>
      <PageHead icon="key" title="Access & sharing" />
      {noPerms ? (
        <div className="banner-warn">The current snapshot was scanned without Permissions depth, so these lists are empty. Request a scan that includes Permissions.</div>
      ) : null}
      {ov.data ? (
        <div className="kpis">
          <Kpi icon="link" label="Anyone links" value={num(ov.data.anyone_links)} alert={ov.data.anyone_links > 0} onClick={() => setParams({ tab: "links", scope: "anonymous" })} />
          <Kpi icon="link" label="Org links" value={compact(ov.data.org_links)} onClick={() => setParams({ tab: "links", scope: "organization" })} />
          <Kpi icon="person" label="External users" value={num(ov.data.external_users)} onClick={() => setParams({ tab: "external", scope: undefined })} />
          <Kpi icon="key" label="Unique permissions" value={compact(ov.data.unique_perm_objects)} sub="items that don't inherit" onClick={() => setParams({ tab: "broken", scope: undefined })} />
        </div>
      ) : null}
      <Tabs
        tabs={[
          { id: "links", label: "Sharing links", icon: "link" },
          { id: "external", label: "External users", icon: "person" },
          { id: "everyone", label: "Everyone", icon: "globe" },
          { id: "broken", label: "Broken inheritance", icon: "key" },
          { id: "departed", label: "Departed users", icon: "warn" },
        ]}
        value={tab}
        onChange={(t) => setParams({ tab: t, scope: undefined, edit: undefined, noexp: undefined, lsort: undefined, ldir: undefined })}
      >
        {tab === "links" ? <LinksGrid /> : null}
        {tab === "external" ? <External /> : null}
        {tab === "everyone" ? <Everyone /> : null}
        {tab === "broken" ? <Broken /> : null}
        {tab === "departed" ? <Departed /> : null}
      </Tabs>
    </>
  );
}

/** Sharing links, tenant-wide or for one site. Filters live in the URL. */
export function LinksGrid({ siteKey }: { siteKey?: number }) {
  const r = useRoute();
  const { openProps } = useApp();
  const p = r.params;
  const params = { siteKey, scope: p.get("scope") ?? undefined, edit: p.get("edit") === "1", neverExpires: p.get("noexp") === "1", sort: p.get("lsort") ?? undefined, dir: (p.get("ldir") as "asc" | "desc" | null) ?? undefined };
  const q = usePaged<LinkRow>("sharing.links", params);
  const [sel, setSel] = useState<number | null>(null);
  useStatus(q.total != null ? `${num(q.total)} link(s)` : "");
  useExport("sharing.links", params);
  const toggle = (k: string, v = "1") => setParams({ [k]: p.get(k) === v ? undefined : v });
  const cols: Column<LinkRow>[] = [
    { key: "name", label: "Item", width: 220, sort: "name" },
    ...(siteKey ? [] : [{ key: "site_title", label: "Site", width: 150, sort: "site" } as Column<LinkRow>]),
    { key: "scope", label: "Who", width: 110, sort: "scope", render: (l) => (l.scope === "anonymous" ? <span className="pill bad">Anyone</span> : (SCOPE_LABEL[l.scope] ?? l.scope)) },
    { key: "link_type", label: "Can", width: 55, sort: "type", render: (l) => (l.link_type === "edit" ? <b>Edit</b> : l.link_type) },
    { key: "created_by", label: "Created by", width: 120, sort: "createdBy" },
    { key: "created_at", label: "Created", width: 85, sort: "created", render: (l) => date(l.created_at) },
    { key: "expires_at", label: "Expires", width: 85, sort: "expires", render: (l) => (l.expires_at ? date(l.expires_at) : <span style={{ color: "#800000" }}>Never</span>) },
    { key: "has_password", label: "Password", width: 65, sort: "password", render: (l) => (l.has_password ? "Yes" : "") },
    { key: "path", label: "Path", fill: true, sort: "path", render: (l) => <span className="dim">{l.path}</span> },
  ];
  return (
    <>
      <div className="chips">
        <Chip on={params.scope === "anonymous"} onClick={() => toggle("scope", "anonymous")}>
          Anyone
        </Chip>
        <Chip on={params.scope === "organization"} onClick={() => toggle("scope", "organization")}>
          Organization
        </Chip>
        <Chip on={params.scope === "users"} onClick={() => toggle("scope", "users")}>
          Specific people
        </Chip>
        <Chip on={params.edit} onClick={() => toggle("edit")}>
          Can edit
        </Chip>
        <Chip on={params.neverExpires} onClick={() => toggle("noexp")}>
          Never expires
        </Chip>
      </div>
      {q.error ? <ErrorPanel error={q.error} /> : null}
      <Grid
        columns={cols}
        rows={q.rows}
        rowKey={(l) => l.link_key}
        icon={() => "link"}
        selected={sel}
        onSelect={(l) => setSel(l.link_key)}
        onOpen={(l) => (l.item_key ? openProps({ type: "item", key: l.item_key, title: l.name }) : openProps({ type: "site", key: l.site_key, title: l.site_title }))}
        id="links"
        sort={params.sort ?? "created"}
        dir={params.dir}
        onSort={(k, d) => setParams({ lsort: k, ldir: d })}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="No sharing links match."
      />
    </>
  );
}

interface ExtRow {
  principal_key: number;
  display_name: string;
  email: string | null;
  upn: string | null;
  last_sign_in: string | null;
  account_enabled: boolean | null;
  sites: number;
  items: number;
  highest_role: string;
}
function External() {
  const q = usePaged<ExtRow>("access.external", {});
  const [sel, setSel] = useState<number | null>(null);
  useStatus(`${num(q.rows.length)}${q.hasNextPage ? "+" : ""} external user(s)`);
  useExport("access.external", {});
  return (
    <Grid
      id="external"
      columns={[
        { key: "display_name", label: "Name", width: 200 },
        { key: "email", label: "Email", width: 220 },
        { key: "sites", label: "Sites", width: 55, num: true },
        { key: "items", label: "Items", width: 60, num: true },
        { key: "highest_role", label: "Highest", width: 90 },
        { key: "last_sign_in", label: "Last sign-in", width: 95, render: (x) => ago(x.last_sign_in) },
        { key: "account_enabled", label: "Enabled", width: 60, render: (x) => (x.account_enabled === false ? "No" : "Yes") },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      rows={q.rows}
      rowKey={(x) => x.principal_key}
      icon={() => "person"}
      selected={sel}
      onSelect={(x) => setSel(x.principal_key)}
      onOpen={(x) => navigate(href("/people", { p: x.principal_key }))}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
      empty="No external users have access."
    />
  );
}

interface EveryoneRow {
  claim: string;
  level: string;
  location: string;
  role: string;
  site_key: number;
  item_key: number | null;
}
function Everyone() {
  const q = usePaged<EveryoneRow>("access.everyone", {});
  const { openProps } = useApp();
  const [sel, setSel] = useState<string | null>(null);
  const key = (x: EveryoneRow, ) => `${x.site_key}|${x.item_key}|${x.location}|${x.claim}`;
  useStatus(`${num(q.rows.length)}${q.hasNextPage ? "+" : ""} grant(s) to everyone`);
  useExport("access.everyone", {});
  return (
    <Grid
      id="everyone"
      columns={[
        { key: "claim", label: "Granted to", width: 230 },
        { key: "role", label: "Permission", width: 90 },
        { key: "level", label: "Level", width: 60 },
        { key: "location", label: "Location", fill: true },
      ]}
      rows={q.rows}
      rowKey={key}
      icon={() => "globe"}
      selected={sel}
      onSelect={(x) => setSel(key(x))}
      onOpen={(x) => (x.item_key ? openProps({ type: "item", key: x.item_key }) : navigate(href(`/sites/${x.site_key}`, { tab: "access" })))}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
      empty="Nothing is shared with Everyone or Everyone except external users."
    />
  );
}

interface BrokenRow {
  site_key: number;
  title: string;
  drive_key: number;
  library: string;
  unique_objects: number;
  deepest: number;
}
function Broken() {
  const q = usePaged<BrokenRow>("access.broken", {});
  const [sel, setSel] = useState<number | null>(null);
  useStatus(`${num(q.rows.length)}${q.hasNextPage ? "+" : ""} libraries with unique permissions`);
  useExport("access.broken", {});
  return (
    <Grid
      id="broken"
      columns={[
        { key: "title", label: "Site", width: 220 },
        { key: "library", label: "Library", width: 170 },
        { key: "unique_objects", label: "Unique items", width: 90, num: true },
        { key: "deepest", label: "Deepest level", width: 90, num: true },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      rows={q.rows}
      rowKey={(x) => x.drive_key}
      icon={() => "drive"}
      selected={sel}
      onSelect={(x) => setSel(x.drive_key)}
      onOpen={(x) => navigate(href(`/sites/${x.site_key}`, { tab: "access" }))}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
      empty="Every library inherits its permissions."
    />
  );
}

interface DepartedRow {
  principal_key: number;
  display_name: string;
  upn: string;
  account_enabled: boolean | null;
  last_sign_in: string | null;
  grants: number;
  files_created: number;
  onedrive_bytes: number | null;
}
function Departed() {
  const q = usePaged<DepartedRow>("people.departed", {});
  const [sel, setSel] = useState<number | null>(null);
  useStatus(`${num(q.rows.length)}${q.hasNextPage ? "+" : ""} departed user(s)`);
  useExport("people.departed", {});
  return (
    <>
      <div className="dim">Accounts that are disabled or haven&rsquo;t signed in for {String(q.first?.days ?? 90)} days but still have access or content.</div>
      <Grid
        id="departed"
        columns={[
          { key: "display_name", label: "Name", width: 180 },
          { key: "upn", label: "Account", width: 220 },
          { key: "account_enabled", label: "Enabled", width: 60, render: (x) => (x.account_enabled === false ? <b style={{ color: "#800000" }}>No</b> : "Yes") },
          { key: "last_sign_in", label: "Last sign-in", width: 90, render: (x) => ago(x.last_sign_in) },
          { key: "grants", label: "Direct access", width: 90, num: true },
          { key: "files_created", label: "Files created", width: 90, num: true },
          { key: "onedrive_bytes", label: "OneDrive", width: 80, num: true, render: (x) => bytes(x.onedrive_bytes) },
          { key: "pad", label: "", fill: true, render: () => "" },
        ]}
        rows={q.rows}
        rowKey={(x) => x.principal_key}
        icon={() => "person"}
        selected={sel}
        onSelect={(x) => setSel(x.principal_key)}
        onOpen={(x) => navigate(href("/people", { p: x.principal_key }))}
        hasMore={q.hasNextPage}
        loadMore={() => void q.fetchNextPage()}
        loading={q.isFetching}
        empty="No departed users with access or content."
      />
    </>
  );
}
