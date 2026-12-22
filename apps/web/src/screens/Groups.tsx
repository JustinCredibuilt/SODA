import { useEffect, useState } from "react";
import { ErrorPanel, GroupBox, Loading, Select } from "../kit/controls.tsx";
import { Highlight, SplitPane, Suggest } from "../kit/panes.tsx";
import { Grid } from "../kit/Grid.tsx";
import { Icon } from "../kit/Icon.tsx";
import { useOp, usePaged } from "../lib/api.ts";
import { useExport, useStatus } from "../lib/app.tsx";
import { num, PRINCIPAL_LABEL, principalIcon } from "../lib/format.ts";
import { navigate, setParams, useRoute } from "../lib/router.ts";
import { AccessGrid, type AccessRow } from "./AccessGrid.tsx";
import { More, PageHead } from "./common.tsx";

interface Group {
  principal_key: number;
  kind: string;
  display_name: string;
  email: string | null;
  /** The site a SharePoint group belongs to. */
  site_key: number | null;
  site_title: string | null;
  /** Users and guests, nested groups included. Null for the Everyone claims. */
  members: number | null;
}

const TYPES = [
  { value: "", label: "All types" },
  { value: "m365", label: "Microsoft 365 groups" },
  { value: "security", label: "Security groups" },
  { value: "sharepoint", label: "SharePoint groups" },
  { value: "everyone", label: "Everyone claims" },
];

export function Groups() {
  const r = useRoute();
  const pk = r.params.get("p") ? Number(r.params.get("p")) : null;
  const kind = r.params.get("type") ?? undefined;
  const [q, setQ] = useState(r.params.get("q") ?? "");
  // Same timing as People: suggestions follow the typing closely, the list a little behind.
  const [fast, setFast] = useState(q);
  useEffect(() => {
    const t1 = setTimeout(() => setFast(q.trim()), 120);
    const t2 = setTimeout(() => setParams({ q: q.trim() || undefined }), 350);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [q]);
  const suggest = useOp<{ items: Group[] }>("groups.search", { q: fast, kind, limit: 8 }, { enabled: fast.length >= 1, keepPrevious: true });
  const listQ = r.params.get("q") ?? "";
  const search = usePaged<Group>("groups.search", { q: listQ || undefined, kind }, { limit: 100 });
  const open = (g: Group) => setParams({ p: g.principal_key }, { replace: false });

  return (
    <>
      <PageHead icon="team" title="Groups" sub={search.total != null ? num(search.total) : undefined} />
      <SplitPane
        id="groups-list"
        initial={300}
        min={180}
        max={600}
        left={
          <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0 }}>
            <Suggest
              value={q}
              onChange={setQ}
              items={q.trim() ? (suggest.data?.items ?? []) : []}
              loading={suggest.isFetching}
              itemKey={(g) => g.principal_key}
              onPick={(g) => {
                setQ(g.display_name);
                open(g);
              }}
              placeholder="Find a group by name or email"
              autoFocus={!pk}
              render={(g, typed) => (
                <>
                  <Icon name={principalIcon(g.kind)} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    <Highlight text={g.display_name} q={typed} />
                    <span className="dim"> · {g.site_title ?? PRINCIPAL_LABEL[g.kind]}</span>
                  </span>
                </>
              )}
            />
            <Select aria-label="Group type" value={kind ?? ""} onChange={(e) => setParams({ type: e.target.value || undefined })} options={TYPES} style={{ width: "100%" }} />
            <Grid
              id="groups-search"
              columns={[
                { key: "display_name", label: "Name", fill: true },
                { key: "members", label: "Members", width: 65, num: true, render: (g) => num(g.members) },
              ]}
              rows={search.rows}
              rowKey={(g) => g.principal_key}
              icon={(g) => principalIcon(g.kind)}
              selected={pk}
              onSelect={open}
              hasMore={search.hasNextPage}
              loadMore={() => void search.fetchNextPage()}
              loading={search.isFetching}
              empty={listQ || kind ? "No groups match." : "No groups in the current snapshot."}
            />
          </div>
        }
        right={pk ? <GroupView key={pk} principalKey={pk} /> : <div className="center-fill">Pick a group to see everywhere it has permissions.</div>}
      />
    </>
  );
}

function GroupView({ principalKey }: { principalKey: number }) {
  const q = usePaged<AccessRow>("access.group", { principalKey });
  const first = q.first as unknown as { group?: Group; summary?: { sites: number; libraries: number; items: number } } | undefined;
  const g = first?.group;
  const s = first?.summary;
  useStatus(g ? `${g.display_name} · ${num(q.rows.length)}${q.hasNextPage ? "+" : ""} access entries` : "");
  useExport("access.group", { principalKey });
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!g) return <Loading />;
  return (
    <>
      <GroupBox label={PRINCIPAL_LABEL[g.kind] ?? "Group"}>
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
          <Icon name={principalIcon(g.kind)} size={48} />
          <div className="kv selectable" style={{ flex: 1 }}>
            <span>Name</span>
            <b>{g.display_name}</b>
            {g.email ? (
              <>
                <span>Email</span>
                <span>{g.email}</span>
              </>
            ) : null}
            {g.site_key ? (
              <>
                <span>Site</span>
                <span>
                  <More onClick={() => navigate(`/sites/${g.site_key}`)}>{g.site_title ?? "Open site"}</More>
                </span>
              </>
            ) : null}
            {g.members != null ? (
              <>
                <span>Members</span>
                <span>{num(g.members)}</span>
              </>
            ) : null}
            {s ? (
              <>
                <span>Access</span>
                <span>
                  {num(s.sites)} sites · {num(s.libraries)} libraries · {num(s.items)} folders/files
                </span>
              </>
            ) : null}
          </div>
        </div>
      </GroupBox>
      <AccessGrid id="group-access" q={q} empty="This group has no permissions in the current snapshot." />
    </>
  );
}
