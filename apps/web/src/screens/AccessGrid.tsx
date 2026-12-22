import { useState } from "react";
import { Grid } from "../kit/Grid.tsx";
import type { usePaged } from "../lib/api.ts";
import { useApp } from "../lib/app.tsx";
import { num } from "../lib/format.ts";
import { href, navigate } from "../lib/router.ts";

export interface AccessRow {
  level: string;
  location: string;
  role: string;
  via: string;
  items: number | null;
  site_key: number;
  item_key: number | null;
}

/** Where a person or group has access (access.user, access.group). Double-click opens the place. */
export function AccessGrid({ id, q, empty }: { id: string; q: ReturnType<typeof usePaged<AccessRow>>; empty: string }) {
  const { openProps } = useApp();
  const [sel, setSel] = useState<string | null>(null);
  const key = (x: AccessRow) => `${x.site_key}|${x.item_key}|${x.location}|${x.via}|${x.role}`;
  return (
    <Grid
      id={id}
      columns={[
        { key: "location", label: "Location", width: 280 },
        { key: "level", label: "Level", width: 60 },
        { key: "role", label: "Permission", width: 95 },
        { key: "via", label: "Via", width: 220 },
        { key: "items", label: "Items covered", width: 95, num: true, render: (x) => num(x.items) },
        { key: "pad", label: "", fill: true, render: () => "" },
      ]}
      rows={q.rows}
      rowKey={key}
      icon={(x) => (x.level === "site" ? "globe" : x.level === "library" || x.level === "list" ? "drive" : x.level === "folder" ? "folder" : "doc")}
      selected={sel}
      onSelect={(x) => setSel(key(x))}
      onOpen={(x) => (x.item_key ? openProps({ type: "item", key: x.item_key }) : navigate(href(`/sites/${x.site_key}`, { tab: "access" })))}
      hasMore={q.hasNextPage}
      loadMore={() => void q.fetchNextPage()}
      loading={q.isFetching}
      empty={empty}
    />
  );
}
