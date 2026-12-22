import { useState } from "react";
import { GroupBox, Tabs } from "../kit/controls.tsx";
import { Grid } from "../kit/Grid.tsx";
import { usePaged } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { bytes, date, KIND_LABEL, num, principalIcon, siteIcon } from "../lib/format.ts";
import { href, navigate, principalHref, setParams, useRoute } from "../lib/router.ts";
import { PageHead } from "./common.tsx";

export function Search() {
  const r = useRoute();
  const q = r.params.get("q") ?? "";
  const tab = r.params.get("in") ?? "files";
  const ok = q.length >= 2;
  const sites = usePaged<{ site_key: number; title: string; url: string; kind: string; scan_status: string; storage_used: number }>("sites.list", { search: q, sort: "storage" }, { enabled: ok, limit: 100 });
  const files = usePaged<{ item_key: number; name: string; is_folder: boolean; size: number; site_title: string; path: string; modified_at: string | null; site_key: number; drive_key: number; parent_key: number }>("items.search", { q, contains: true }, { enabled: ok, limit: 200 });
  const people = usePaged<{ principal_key: number; kind: string; display_name: string; upn: string | null }>("people.search", { q }, { enabled: ok, limit: 100 });
  const { openProps } = useApp();
  const [sel, setSel] = useState<string | number | null>(null);
  const more = (n: number, more: boolean) => `${num(n)}${more ? "+" : ""}`;
  useStatus(ok ? `${more(files.rows.length, !!files.hasNextPage)} files · ${more(sites.rows.length, !!sites.hasNextPage)} sites · ${more(people.rows.length, !!people.hasNextPage)} people and groups` : "");
  useExport(tab === "files" ? "items.search" : tab === "sites" ? "sites.list" : "people.search", tab === "files" ? { q, contains: true } : tab === "sites" ? { search: q } : { q });

  if (!ok)
    return (
      <>
        <PageHead icon="search" title="Search" />
        <GroupBox label="Find">Type at least two characters in the Search box on the toolbar.</GroupBox>
      </>
    );
  return (
    <>
      <PageHead icon="search" title={`Search results for “${q}”`} />
      <Tabs
        tabs={[
          { id: "files", label: `Files and folders (${more(files.rows.length, !!files.hasNextPage)})`, icon: "doc" },
          { id: "sites", label: `Sites (${more(sites.rows.length, !!sites.hasNextPage)})`, icon: "globe" },
          { id: "people", label: `People and groups (${more(people.rows.length, !!people.hasNextPage)})`, icon: "people" },
        ]}
        value={tab}
        onChange={(t) => setParams({ in: t === "files" ? undefined : t })}
      >
        {tab === "files" ? (
          <Grid
            id="search-files"
            columns={[
              { key: "name", label: "Name", width: 240 },
              { key: "size", label: "Size", width: 80, num: true, render: (x) => bytes(x.size) },
              { key: "site_title", label: "Site", width: 160 },
              { key: "modified_at", label: "Modified", width: 85, render: (x) => date(x.modified_at) },
              { key: "path", label: "Path", fill: true, render: (x) => <span className="dim">{x.path}</span> },
            ]}
            rows={files.rows}
            rowKey={(x) => x.item_key}
            icon={(x) => (x.is_folder ? "folder" : "doc")}
            selected={sel}
            onSelect={(x) => setSel(x.item_key)}
            onOpen={(x) => (x.is_folder ? navigate(href("/explorer", { site: x.site_key, drive: x.drive_key, folder: x.item_key })) : openProps({ type: "item", key: x.item_key, title: x.name }))}
            hasMore={files.hasNextPage}
            loadMore={() => void files.fetchNextPage()}
            loading={files.isFetching}
            empty="No files or folders match."
          />
        ) : null}
        {tab === "sites" ? (
          <Grid
            id="search-sites"
            columns={[
              { key: "title", label: "Site", width: 240 },
              { key: "kind", label: "Kind", width: 110, render: (x) => KIND_LABEL[x.kind] ?? x.kind },
              { key: "storage_used", label: "Used", width: 85, num: true, render: (x) => bytes(x.storage_used) },
              { key: "url", label: "URL", fill: true, render: (x) => <span className="dim">{x.url}</span> },
            ]}
            rows={sites.rows}
            rowKey={(x) => x.site_key}
            icon={(x) => siteIcon(x.kind, x.scan_status)}
            selected={sel}
            onSelect={(x) => setSel(x.site_key)}
            onOpen={(x) => navigate(`/sites/${x.site_key}`)}
            hasMore={sites.hasNextPage}
            loadMore={() => void sites.fetchNextPage()}
            loading={sites.isFetching}
            empty="No sites match."
          />
        ) : null}
        {tab === "people" ? (
          <Grid
            id="search-people"
            columns={[
              { key: "display_name", label: "Name", width: 220 },
              { key: "upn", label: "Account", fill: true },
            ]}
            rows={people.rows}
            rowKey={(x) => x.principal_key}
            icon={(x) => principalIcon(x.kind)}
            selected={sel}
            onSelect={(x) => setSel(x.principal_key)}
            onOpen={(x) => navigate(principalHref(x))}
            hasMore={people.hasNextPage}
            loadMore={() => void people.fetchNextPage()}
            loading={people.isFetching}
            empty="Nobody matches."
          />
        ) : null}
      </Tabs>
    </>
  );
}
