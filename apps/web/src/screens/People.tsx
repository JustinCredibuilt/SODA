import { useEffect, useState } from "react";
import { Button, ErrorPanel, GroupBox, Loading } from "../kit/controls.tsx";
import { Highlight, SplitPane, Suggest } from "../kit/panes.tsx";
import { Grid } from "../kit/Grid.tsx";
import { Icon } from "../kit/Icon.tsx";
import { useOp, usePaged } from "../lib/api.ts";
import { useExport, useStatus } from "../lib/app.tsx";
import { ago, bytes, num, PRINCIPAL_LABEL, principalIcon } from "../lib/format.ts";
import { href, isGroup, navigate, principalHref, setParams, useRoute } from "../lib/router.ts";
import { AccessGrid, type AccessRow } from "./AccessGrid.tsx";
import { PageHead } from "./common.tsx";

interface Person {
  principal_key: number;
  kind: string;
  display_name: string;
  upn: string | null;
  email: string | null;
  is_external: boolean;
  account_enabled: boolean | null;
  last_sign_in: string | null;
}

export function People() {
  const r = useRoute();
  const pk = r.params.get("p") ? Number(r.params.get("p")) : null;
  const [q, setQ] = useState(r.params.get("q") ?? "");
  // Suggestions follow the typing closely; the list below follows a little behind (and is kept in the URL).
  const [fast, setFast] = useState(q);
  useEffect(() => {
    const t1 = setTimeout(() => setFast(q.trim()), 120);
    const t2 = setTimeout(() => setParams({ q: q.trim() || undefined }), 350);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [q]);
  const suggest = useOp<{ items: Person[] }>("people.search", { q: fast, limit: 8 }, { enabled: fast.length >= 1, keepPrevious: true });
  const listQ = r.params.get("q") ?? "";
  const search = usePaged<Person>("people.search", { q: listQ || undefined }, { enabled: listQ.length >= 1, limit: 100 });
  const [sel, setSel] = useState<number | null>(null);
  const open = (p: Person) => {
    if (isGroup(p.kind)) return navigate(principalHref(p));
    setSel(p.principal_key);
    setParams({ p: p.principal_key }, { replace: false });
  };

  return (
    <>
      <PageHead icon="people" title="People" />
      <SplitPane
        id="people-list"
        initial={280}
        min={180}
        max={600}
        left={
          <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0 }}>
            <Suggest
              value={q}
              onChange={setQ}
              items={q.trim() ? (suggest.data?.items ?? []) : []}
              loading={suggest.isFetching}
              itemKey={(p) => p.principal_key}
              onPick={(p) => {
                setQ(p.display_name);
                open(p);
              }}
              placeholder="Find a person by name or email"
              autoFocus={!pk}
              render={(p, typed) => (
                <>
                  <Icon name={principalIcon(p.kind)} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    <Highlight text={p.display_name ?? ""} q={typed} />
                    {p.upn || p.email ? (
                      <span className="dim">
                        {" "}
                        · <Highlight text={p.upn ?? p.email ?? ""} q={typed} />
                      </span>
                    ) : null}
                  </span>
                </>
              )}
            />
            <Grid
              id="people-search"
              columns={[{ key: "display_name", label: "Name", fill: true, render: (p) => p.display_name }]}
              rows={search.rows}
              rowKey={(p) => p.principal_key}
              icon={(p) => principalIcon(p.kind)}
              selected={pk ?? sel}
              onSelect={open}
              hasMore={search.hasNextPage}
              loadMore={() => void search.fetchNextPage()}
              loading={search.isFetching}
              empty={listQ ? "Nobody matches." : "Start typing a name or email."}
            />
          </div>
        }
        right={pk ? <PersonView key={pk} principalKey={pk} /> : <div className="center-fill">Pick a person to see everything they can access.</div>}
      />
    </>
  );
}

function PersonView({ principalKey }: { principalKey: number }) {
  const q = usePaged<AccessRow>("access.user", { principalKey });
  const first = q.first as unknown as { person?: Person; summary?: { sites: number; libraries: number; items: number; files_created: number; bytes_created: number } } | undefined;
  const p = first?.person;
  const s = first?.summary;
  useStatus(p ? `${p.display_name} · ${num(q.rows.length)}${q.hasNextPage ? "+" : ""} access entries` : "");
  useExport("access.user", { principalKey });
  // Links that point here with a group open the group instead.
  const group = p && isGroup(p.kind) ? principalHref(p) : null;
  useEffect(() => {
    if (group) navigate(group, { replace: true });
  }, [group]);
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!p || group) return <Loading />;
  return (
    <>
      <GroupBox label={p.is_external ? "External user" : PRINCIPAL_LABEL[p.kind] ?? "Person"}>
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
          <Icon name="person" size={48} />
          <div className="kv selectable" style={{ flex: 1 }}>
            <span>Name</span>
            <b>{p.display_name}</b>
            <span>Account</span>
            <span>{p.upn ?? p.email ?? ""}</span>
            <span>Status</span>
            <span>
              {p.account_enabled === false ? <b style={{ color: "#800000" }}>Disabled</b> : "Enabled"} · last sign-in {ago(p.last_sign_in)}
            </span>
            {s ? (
              <>
                <span>Access</span>
                <span>
                  {num(s.sites)} sites · {num(s.libraries)} libraries · {num(s.items)} folders/files directly
                </span>
                <span>Created</span>
                <span>
                  {num(s.files_created)} files ({bytes(s.bytes_created)})
                </span>
              </>
            ) : null}
          </div>
          <Button onClick={() => navigate(href("/search", { q: p.display_name }))}>Find content…</Button>
        </div>
      </GroupBox>
      <AccessGrid id="person-access" q={q} empty="No access found for this person in the current snapshot." />
    </>
  );
}
