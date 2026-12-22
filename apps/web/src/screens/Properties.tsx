import { useEffect, useState } from "react";
import { Button, ErrorPanel, GroupBox, Loading, Tabs } from "../kit/controls.tsx";
import { Icon } from "../kit/Icon.tsx";
import { Window } from "../kit/Window.tsx";
import { useOp } from "../lib/api.ts";
import type { PropsTarget } from "../lib/app.tsx";
import { ago, bytes, date, dateTime, KIND_LABEL, num, PRINCIPAL_LABEL, principalIcon, SCOPE_LABEL, siteIcon, pct } from "../lib/format.ts";
import { href, navigate, principalHref } from "../lib/router.ts";

interface Who {
  inheritedFrom: { kind: string; url: string; unique: boolean } | null;
  principals: { principal_key: number; kind: string; display_name: string; is_external: boolean; role: string; members: number }[];
}
interface ItemData {
  item: {
    item_key: number;
    name: string;
    is_folder: boolean;
    path: string;
    size: number;
    total_files: number | null;
    modified_at: string | null;
    created_at: string | null;
    modified_by_name: string | null;
    created_by_name: string | null;
    has_unique_perms: boolean;
    site_key: number;
    drive_key: number;
    parent_key: number | null;
    site_title: string;
    library: string;
    library_url: string;
  };
  access: Who;
  links: { link_key: number; scope: string; link_type: string; expires_at: string | null; created_by: string | null }[];
}
interface SiteData {
  site: {
    site_key: number;
    title: string;
    url: string;
    kind: string;
    template: string;
    created_at: string | null;
    last_activity: string | null;
    storage_used: number;
    storage_quota: number | null;
    file_count: number;
    folder_count: number;
    drive_count: number;
    owner_count: number;
    sharing_cap: string | null;
    sensitivity: string | null;
    scan_status: string;
    anyone_links: number;
    external_principals: number;
    unique_perm_objects: number;
  };
  owner: { display_name: string; upn: string } | null;
  owners: { principal_key: number; display_name: string; upn: string | null }[];
}

/** Floating "Properties" window for a site or an item, like a file's Properties sheet. */
export function PropertiesWindow({ target, index, active, onFocus, onClose }: { target: PropsTarget & { asked?: number }; index: number; active: boolean; onFocus: () => void; onClose: () => void }) {
  const [tab, setTab] = useState(target.tab ?? "general");
  useEffect(() => {
    if (target.tab) setTab(target.tab); // asked for again while the window is already open
  }, [target.tab, target.asked]);
  const at = { x: Math.max(20, window.innerWidth - 420 - index * 24), y: 70 + index * 24 };
  const item = useOp<ItemData>("items.get", { itemKey: target.key }, { enabled: target.type === "item" });
  const site = useOp<SiteData>("sites.get", { siteKey: target.key }, { enabled: target.type === "site" });
  const siteWho = useOp<Who>("access.who", { siteKey: target.key }, { enabled: target.type === "site" && tab === "access" });
  const name = target.type === "item" ? item.data?.item.name : site.data?.site.title;
  const err = item.error ?? site.error;

  return (
    <Window title={`${name ?? target.title ?? "…"} Properties`} icon={target.type === "site" ? "globe" : item.data?.item.is_folder ? "folder" : "doc"} floating at={at} width={380} height={440} active={active} onFocus={onFocus} onClose={onClose} zIndex={active ? 40 : 30}>
      <div style={{ padding: 6, display: "flex", flexDirection: "column", flex: 1, minHeight: 0, gap: 8 }}>
        <Tabs
          tabs={[
            { id: "general", label: "General" },
            { id: "access", label: "Access" },
            ...(target.type === "item" ? [{ id: "sharing", label: "Sharing" }] : []),
          ]}
          value={tab}
          onChange={setTab}
          bodyStyle={{ overflow: "auto" }}
        >
          {err ? <ErrorPanel error={err} /> : null}
          {target.type === "item" ? item.data ? <ItemTab d={item.data} tab={tab} /> : <Loading /> : null}
          {target.type === "site" ? (site.data ? tab === "general" ? <SiteGeneral d={site.data} /> : <SiteAccessTab d={site.data} who={siteWho.data} /> : <Loading />) : null}
        </Tabs>
        <div className="dlg-buttons">
          {target.type === "item" && item.data ? (
            <Button
              onClick={() => {
                const i = item.data!.item;
                navigate(href("/explorer", { site: i.site_key, drive: i.drive_key, folder: i.is_folder ? i.item_key : (i.parent_key ?? undefined) }));
                onClose();
              }}
            >
              Show in Explorer
            </Button>
          ) : null}
          {target.type === "site" ? (
            <Button
              onClick={() => {
                navigate(`/sites/${target.key}`);
                onClose();
              }}
            >
              Open site
            </Button>
          ) : null}
          <Button primary onClick={onClose}>
            OK
          </Button>
        </div>
      </div>
    </Window>
  );
}

function Header({ icon, title }: { icon: Parameters<typeof Icon>[0]["name"]; title: string }) {
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Icon name={icon} size={32} />
        <b className="selectable" style={{ wordBreak: "break-all" }}>
          {title}
        </b>
      </div>
      <div className="etched-h" />
    </>
  );
}

function SiteGeneral({ d }: { d: SiteData }) {
  const s = d.site;
  return (
    <>
      <Header icon={siteIcon(s.kind, s.scan_status)} title={s.title} />
      <div className="kv selectable">
        <span>Type:</span>
        <span>
          {KIND_LABEL[s.kind] ?? s.kind} ({s.template})
        </span>
        <span>Location:</span>
        <span style={{ wordBreak: "break-all" }}>{s.url}</span>
      </div>
      <div className="etched-h" />
      <div className="kv">
        <span>Used:</span>
        <span>
          {bytes(s.storage_used)}
          {s.storage_quota ? ` of ${bytes(s.storage_quota)} (${pct((100 * s.storage_used) / s.storage_quota)})` : ""}
        </span>
        <span>Contains:</span>
        <span>
          {num(s.file_count)} files, {num(s.folder_count)} folders in {num(s.drive_count)} libraries
        </span>
      </div>
      <div className="etched-h" />
      <div className="kv">
        <span>Created:</span>
        <span>{date(s.created_at)}</span>
        <span>Last activity:</span>
        <span>
          {dateTime(s.last_activity)} ({ago(s.last_activity)})
        </span>
        <span>Owner:</span>
        <span>{d.owner?.display_name ?? (s.owner_count ? `${s.owner_count} owner(s)` : "None found")}</span>
        <span>Sharing:</span>
        <span>{s.sharing_cap ?? "—"}</span>
        <span>Label:</span>
        <span>{s.sensitivity ?? "None"}</span>
        <span>Exposure:</span>
        <span>
          {num(s.anyone_links)} Anyone links · {num(s.external_principals)} external · {num(s.unique_perm_objects)} unique
        </span>
      </div>
    </>
  );
}

function ItemTab({ d, tab }: { d: ItemData; tab: string }) {
  const i = d.item;
  if (tab === "access") return <WhoList who={d.access} />;
  if (tab === "sharing")
    return d.links.length ? (
      <table className="tbl">
        <thead>
          <tr>
            <th>Who</th>
            <th>Can</th>
            <th>Expires</th>
            <th>Created by</th>
          </tr>
        </thead>
        <tbody>
          {d.links.map((l) => (
            <tr key={l.link_key}>
              <td>{l.scope === "anonymous" ? <span className="pill bad">Anyone</span> : (SCOPE_LABEL[l.scope] ?? l.scope)}</td>
              <td>{l.link_type}</td>
              <td>{l.expires_at ? date(l.expires_at) : "Never"}</td>
              <td>{l.created_by ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div className="dim">No sharing links on this {i.is_folder ? "folder" : "file"}.</div>
    );
  return (
    <>
      <Header icon={i.is_folder ? "folder" : "doc"} title={i.name} />
      <div className="kv selectable">
        <span>Type:</span>
        <span>{i.is_folder ? "Folder" : `${i.name.includes(".") ? i.name.split(".").pop()!.toUpperCase() : ""} file`}</span>
        <span>Location:</span>
        <span style={{ wordBreak: "break-all" }}>
          {i.site_title} › {i.library}
          {i.path}
        </span>
        <span>Size:</span>
        <span>
          {bytes(i.size)} ({num(i.size)} bytes)
        </span>
        {i.is_folder ? (
          <>
            <span>Contains:</span>
            <span>{num(i.total_files)} files</span>
          </>
        ) : null}
      </div>
      <div className="etched-h" />
      <div className="kv">
        <span>Created:</span>
        <span>
          {dateTime(i.created_at)} {i.created_by_name ? `by ${i.created_by_name}` : ""}
        </span>
        <span>Modified:</span>
        <span>
          {dateTime(i.modified_at)} {i.modified_by_name ? `by ${i.modified_by_name}` : ""}
        </span>
      </div>
      <div className="etched-h" />
      <div className="kv">
        <span>Permissions:</span>
        <span>{i.has_unique_perms ? <b>Unique (inheritance broken here)</b> : "Inherited"}</span>
        <span>Links:</span>
        <span>{d.links.length ? `${d.links.length} sharing link(s)` : "None"}</span>
      </div>
    </>
  );
}

function SiteAccessTab({ d, who }: { d: SiteData; who: Who | undefined }) {
  return (
    <>
      <GroupBox label={d.owners.length > 1 ? `Owners (${num(d.site.owner_count)})` : "Owner"}>
        {d.owners.length ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            {d.owners.map((o) => (
              <span key={o.principal_key} style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                <Icon name="person" />
                <button type="button" className="link-btn" onClick={() => navigate(href("/people", { p: o.principal_key }))}>
                  {o.display_name ?? o.upn}
                </button>
                {o.upn ? <span className="dim">{o.upn}</span> : null}
              </span>
            ))}
            {d.site.owner_count > d.owners.length ? <span className="dim">and {num(d.site.owner_count - d.owners.length)} more</span> : null}
          </div>
        ) : (
          <b style={{ color: "#800000" }}>No owner found</b>
        )}
      </GroupBox>
      <WhoList who={who} />
    </>
  );
}

function WhoList({ who }: { who: Who | undefined }) {
  if (!who) return <Loading />;
  if (!who.principals.length) return <div className="dim">No permission data. Run a scan with Permissions depth.</div>;
  return (
    <>
      <div className="dim">{who.inheritedFrom?.unique ? "Unique permissions are set here." : `Inherited from the ${who.inheritedFrom?.kind ?? "parent"}.`}</div>
      <table className="tbl">
        <thead>
          <tr>
            <th>Name</th>
            <th>Permission</th>
          </tr>
        </thead>
        <tbody>
          {who.principals.map((p) => (
            <tr key={p.principal_key} className="link" onClick={() => navigate(principalHref(p))} title={PRINCIPAL_LABEL[p.kind] ?? p.kind}>
              <td>
                <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                  <Icon name={principalIcon(p.kind)} />
                  {p.display_name}
                  {p.is_external ? <span className="pill warn">external</span> : null}
                  {p.members && p.kind !== "user" ? <span className="dim">({num(p.members)})</span> : null}
                </span>
              </td>
              <td>{p.role}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
