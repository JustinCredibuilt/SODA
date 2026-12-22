import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Icon, type IconName } from "./kit/Icon.tsx";
import { Window } from "./kit/Window.tsx";
import { Button, Dialog, MenuBar, MessageBox, Radio, TextField, Tool, type MenuDef } from "./kit/controls.tsx";
import { playDing, setSoundEnabled, soundEnabled } from "./kit/sound.ts";
import { exportCsv, useOp, type Params } from "./lib/api.ts";
import { AppCtx, type AppApi, type Me, type PropsTarget } from "./lib/app.tsx";
import type { AuthConfig } from "./lib/auth.ts";
import { dateTime } from "./lib/format.ts";
import { href, navigate, useRoute } from "./lib/router.ts";
import { PropertiesWindow } from "./screens/Properties.tsx";
import { NewScanDialog } from "./screens/Scans.tsx";
import { Screen, SCREENS, SEARCH } from "./screens/index.tsx";

type Status = {
  snapshot?: { scanId: string; createdAt: string; coverage: { authMode: string; identity: string; sitesVisible: number; sitesAccessDenied: number; sitesLocked?: number; partial: boolean } } | null;
  lastScans?: { scanId: string; status: string }[];
};

let propsSeq = 0;

export function Desktop({ me, config, onShutDown }: { me: Me; config: AuthConfig; onShutDown: (how: "signout" | "restart" | "logon") => void }) {
  const qc = useQueryClient();
  const route = useRoute();
  const [maximized, setMaximized] = useState(true);
  const [minimized, setMinimized] = useState(false);
  const [mainClosed, setMainClosed] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [props, setProps] = useState<(PropsTarget & { id: number; asked: number })[]>([]);
  const [focus, setFocus] = useState<number | "main">("main");
  const [msg, setMsg] = useState<{ title?: string; icon?: "info" | "warn" | "error"; text: ReactNode } | null>(null);
  const [status, setStatus] = useState("");
  const [exp, setExp] = useState<{ op: string; params: Params } | null>(null);
  const [scanDlg, setScanDlg] = useState(false);
  const [shutDlg, setShutDlg] = useState(false);
  const [aboutDlg, setAboutDlg] = useState(false);
  const [keysDlg, setKeysDlg] = useState(false);
  const [sound, setSound] = useState(soundEnabled());
  const isAdmin = me.roles.includes("admin");

  const st = useOp<Status>("status.get", {}, { refetchInterval: 60_000 });
  const snap = st.data?.snapshot ?? null;
  const running = st.data?.lastScans?.find((s) => s.status === "running" || s.status === "queued");

  const screenId = route.parts[0] ?? "overview";
  const screen = [...SCREENS, SEARCH].find((s) => s.id === screenId) ?? SCREENS[0]!;

  const api: AppApi = useMemo(
    () => ({
      me,
      config,
      isAdmin,
      openProps: (t) => {
        setProps((p) => {
          const existing = p.find((x) => x.type === t.type && x.key === t.key);
          if (existing) {
            setFocus(existing.id);
            return t.tab ? p.map((x) => (x === existing ? { ...x, tab: t.tab, asked: x.asked + 1 } : x)) : p;
          }
          const id = ++propsSeq;
          setFocus(id);
          return [...p.slice(-4), { ...t, id, asked: 0 }];
        });
      },
      message: (m) => {
        if (m.icon === "error") playDing();
        setMsg(m);
      },
      setStatus,
      setExport: setExp,
      newScan: () => setScanDlg(true),
    }),
    [me, config, isAdmin],
  );

  const doExport = useCallback(() => {
    if (!exp) return;
    exportCsv(exp.op, exp.params).catch((e: unknown) => api.message({ title: "Export", icon: "error", text: e instanceof Error ? e.message : String(e) }));
  }, [exp, api]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "F5" && !e.ctrlKey) {
        e.preventDefault();
        void qc.invalidateQueries();
      }
      if (e.ctrlKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        doExport();
      }
      if (e.altKey && e.key === "ArrowLeft") history.back();
      if (e.altKey && e.key === "ArrowRight") history.forward();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [qc, doExport]);

  useEffect(() => {
    document.title = `SODA - ${screen.label}`;
  }, [screen.label]);

  const menus: MenuDef[] = [
    {
      label: "File",
      key: "f",
      items: [
        { label: "Export to CSV…", key: "e", accel: "Ctrl+E", icon: "floppy", disabled: !exp, onClick: doExport },
        { label: "", sep: true },
        ...(isAdmin ? [{ label: "New scan…", key: "n", icon: "scan" as IconName, onClick: () => setScanDlg(true) }, { label: "", sep: true }] : []),
        { label: "Shut Down…", key: "u", icon: "shutdown", onClick: () => setShutDlg(true) },
      ],
    },
    {
      label: "View",
      key: "v",
      items: [
        ...SCREENS.map((s) => ({ label: s.label, icon: s.icon, checked: s.id === screen.id, onClick: () => navigate(`/${s.id}`) })),
        { label: "", sep: true },
        { label: "Refresh", key: "r", accel: "F5", icon: "refresh", onClick: () => void qc.invalidateQueries() },
        {
          label: "Reset columns",
          key: "w",
          onClick: () => {
            try {
              Object.keys(localStorage).filter((k) => k.startsWith("soda.cols.")).forEach((k) => localStorage.removeItem(k));
            } catch {
              /* storage unavailable */
            }
            location.reload();
          },
        },
      ],
    },
    {
      label: "Go",
      key: "g",
      items: [
        { label: "Back", key: "b", accel: "Alt+Left", onClick: () => history.back() },
        { label: "Forward", key: "f", accel: "Alt+Right", onClick: () => history.forward() },
        { label: "", sep: true },
        { label: "Search…", key: "s", icon: "search", onClick: () => document.getElementById("soda-search")?.focus() },
      ],
    },
    {
      label: "Help",
      key: "h",
      items: [
        { label: "Keyboard shortcuts", key: "k", onClick: () => setKeysDlg(true) },
        { label: "", sep: true },
        { label: "About SODA", key: "a", icon: "soda", onClick: () => setAboutDlg(true) },
      ],
    },
  ];

  const showMain = !mainClosed && !minimized;
  return (
    <AppCtx.Provider value={api}>
      <div className="desktop" onPointerDown={() => setStartOpen(false)}>
        <DesktopIcons onOpen={(id) => {
          setMainClosed(false);
          setMinimized(false);
          setFocus("main");
          navigate(`/${id}`);
        }} />

        {showMain ? (
          <Window
            title={`SODA - ${screen.label}`}
            icon="soda"
            active={focus === "main"}
            maximized={maximized}
            floating={!maximized}
            at={{ x: 110, y: 20 }}
            width={maximized ? undefined : "min(1100px, calc(100vw - 130px))"}
            height={maximized ? undefined : "calc(100vh - 80px)"}
            onFocus={() => setFocus("main")}
            onMinimize={() => setMinimized(true)}
            onToggleMax={() => setMaximized((m) => !m)}
            onClose={() => setMainClosed(true)}
            zIndex={maximized ? 10 : 15}
          >
            <MenuBar menus={menus} />
            <div className="etched-h" />
            <div className="toolbar">
              <Tool icon="up" label="Back" onClick={() => history.back()} />
              <Tool icon="refresh" label="Refresh" onClick={() => void qc.invalidateQueries()} />
              <span className="sep" />
              <Tool icon="floppy" label="Export" disabled={!exp} onClick={doExport} />
              {isAdmin ? <Tool icon="scan" label="New scan" onClick={() => setScanDlg(true)} /> : null}
              <span className="sep" />
              <SearchBox />
            </div>
            <div className="etched-h" />
            {snap?.coverage.partial ? (
              <div className="banner-warn">
                <Icon name="warn" />
                {snap.coverage.authMode === "delegated" ? `Scanned as ${snap.coverage.identity}: only sites that account can open are included. Totals are partial.` : `${snap.coverage.sitesAccessDenied} site(s) couldn't be read in the last scan. Totals are partial.`}
                <button className="link-btn" onClick={() => navigate(href("/sites", { status: "access_denied" }))}>
                  Show sites
                </button>
              </div>
            ) : null}
            <div className="app-body" style={{ marginTop: 3 }}>
              <div className="nav-pane">
                <div className="nav" role="tree" aria-label="Screens">
                  {SCREENS.map((s) => (
                    <div key={s.id} className={`nav-item${s.id === screen.id ? " sel" : ""}`} role="treeitem" aria-selected={s.id === screen.id} onClick={() => navigate(`/${s.id}`)}>
                      <Icon name={s.icon} />
                      <span className="txt">{s.label}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div className={`content${screen.noScroll ? " no-scroll" : ""}`}>
                <Screen id={screen.id} />
              </div>
            </div>
            <div className="status-bar">
              <div className="grow">{status}</div>
              <div style={{ width: 230 }} title={snap ? `Snapshot ${snap.scanId}` : undefined}>
                {running ? <Icon name="scan" /> : null}
                {running ? "Scan in progress…" : snap ? `Data as of ${dateTime(snap.createdAt)}` : "No scan yet"}
              </div>
              <div style={{ width: 170 }}>
                <Icon name="person" /> {me.name} · {isAdmin ? "Admin" : "Reader"}
              </div>
            </div>
          </Window>
        ) : null}

        {props.map((p, i) => (
          <PropertiesWindow
            key={p.id}
            target={p}
            index={i}
            active={focus === p.id}
            onFocus={() => setFocus(p.id)}
            onClose={() => setProps((x) => x.filter((y) => y.id !== p.id))}
          />
        ))}

        <div className="taskbar" onPointerDown={(e) => e.stopPropagation()}>
          <Button className={`start-btn${startOpen ? " on" : ""}`} onClick={() => setStartOpen((o) => !o)}>
            <Icon name="soda" /> Start
          </Button>
          {!mainClosed ? (
            <Button
              className={`task-btn${showMain && focus === "main" ? " on" : ""}`}
              onClick={() => {
                if (minimized || focus !== "main") {
                  setMinimized(false);
                  setFocus("main");
                } else setMinimized(true);
              }}
            >
              <Icon name="soda" /> <span className="t">SODA - {screen.label}</span>
            </Button>
          ) : null}
          {props.map((p) => (
            <Button key={p.id} className={`task-btn${focus === p.id ? " on" : ""}`} onClick={() => setFocus(p.id)}>
              <Icon name="info" /> <span className="t">{p.title ?? "Properties"}</span>
            </Button>
          ))}
          <div className="tray">
            <button
              className="tray-icon"
              title={sound ? "Sound on (click to mute)" : "Sound off (click to unmute)"}
              onClick={() => {
                setSoundEnabled(!sound);
                setSound(!sound);
              }}
            >
              <span style={{ opacity: sound ? 1 : 0.35 }}>
                <Icon name="speaker" />
              </span>
            </button>
            {running ? (
              <span title="Scan in progress">
                <Icon name="scan" />
              </span>
            ) : null}
            <Clock />
          </div>
        </div>

        {startOpen ? (
          <StartMenu
            isAdmin={isAdmin}
            onPick={(a) => {
              setStartOpen(false);
              if (a === "shutdown") setShutDlg(true);
              else if (a === "scan") setScanDlg(true);
              else if (a === "help") setKeysDlg(true);
              else {
                setMainClosed(false);
                setMinimized(false);
                setFocus("main");
                navigate(`/${a}`);
              }
            }}
          />
        ) : null}

        {scanDlg ? <NewScanDialog onClose={() => setScanDlg(false)} /> : null}
        {shutDlg ? <ShutDownDialog onClose={() => setShutDlg(false)} onOk={(how) => onShutDown(how)} /> : null}
        {aboutDlg ? <AboutDialog me={me} snap={snap} onClose={() => setAboutDlg(false)} /> : null}
        {keysDlg ? <KeysDialog onClose={() => setKeysDlg(false)} /> : null}
        {msg ? <MessageBox title={msg.title ?? "SODA"} icon={msg.icon ?? "info"} text={msg.text} onClose={() => setMsg(null)} /> : null}
      </div>
    </AppCtx.Provider>
  );
}

function SearchBox() {
  const route = useRoute();
  const routeQ = route.parts[0] === "search" ? (route.params.get("q") ?? "") : "";
  const [q, setQ] = useState(routeQ);
  useEffect(() => setQ(routeQ), [routeQ]);
  return (
    <form
      className="address"
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim().length >= 2) navigate(href("/search", { q: q.trim() }));
      }}
    >
      <span>
        <span className="u">S</span>earch
      </span>
      <TextField id="soda-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Sites, files, people…" accessKey="s" />
      <Button small type="submit">
        Go
      </Button>
    </form>
  );
}

function DesktopIcons({ onOpen }: { onOpen: (id: string) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const items: [string, IconName, string][] = [
    ["overview", "computer", "My Tenant"],
    ["sites", "globe", "Sites"],
    ["reports", "chart", "Reports"],
    ["scans", "scan", "Scans"],
  ];
  return (
    <div className="desk-icons">
      {items.map(([id, icon, label]) => (
        <div key={id} className={`desk-icon${sel === id ? " sel" : ""}`} onClick={(e) => (e.stopPropagation(), setSel(id))} onDoubleClick={() => onOpen(id)}>
          <Icon name={icon} size={32} />
          <span className="txt">{label}</span>
        </div>
      ))}
    </div>
  );
}

function StartMenu({ isAdmin, onPick }: { isAdmin: boolean; onPick: (a: string) => void }) {
  const [sub, setSub] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div className="start-menu" ref={ref} onPointerDown={(e) => e.stopPropagation()} role="menu">
      <div className="banner">
        <span>
          <b>SODA</b> 95
        </span>
      </div>
      <ul>
        <li onPointerEnter={() => setSub(true)} onPointerLeave={() => setSub(false)} role="menuitem" aria-haspopup="menu">
          <Icon name="folder" size={32} />
          <span>
            <span className="u">P</span>rograms
          </span>
          <span className="sub-arrow">▸</span>
          {sub ? (
            <div className="submenu win" style={{ padding: 3 }}>
              <ul>
                {SCREENS.map((s) => (
                  <li key={s.id} onClick={() => onPick(s.id)} role="menuitem">
                    <Icon name={s.icon} /> {s.label}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </li>
        <li onClick={() => onPick("search")} role="menuitem" onPointerEnter={() => setSub(false)}>
          <Icon name="search" size={32} />
          <span>
            <span className="u">F</span>ind…
          </span>
        </li>
        {isAdmin ? (
          <li onClick={() => onPick("scan")} role="menuitem" onPointerEnter={() => setSub(false)}>
            <Icon name="scan" size={32} />
            <span>
              <span className="u">N</span>ew scan…
            </span>
          </li>
        ) : null}
        <li onClick={() => onPick("settings")} role="menuitem" onPointerEnter={() => setSub(false)}>
          <Icon name="gear" size={32} />
          <span>
            <span className="u">S</span>ettings
          </span>
        </li>
        <li onClick={() => onPick("help")} role="menuitem" onPointerEnter={() => setSub(false)}>
          <Icon name="help" size={32} />
          <span>
            <span className="u">H</span>elp
          </span>
        </li>
        <li className="sep">
          <hr />
        </li>
        <li onClick={() => onPick("shutdown")} role="menuitem" onPointerEnter={() => setSub(false)}>
          <Icon name="shutdown" size={32} />
          <span>
            Sh<span className="u">u</span>t Down…
          </span>
        </li>
      </ul>
    </div>
  );
}

function Clock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, []);
  return <span title={now.toDateString()}>{now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>;
}

function ShutDownDialog({ onClose, onOk }: { onClose: () => void; onOk: (how: "signout" | "restart" | "logon") => void }) {
  const [how, setHow] = useState<"signout" | "restart" | "logon">("signout");
  return (
    <Dialog title="Shut Down SODA" onClose={onClose} width={380}>
      <div style={{ display: "flex", gap: 14 }}>
        <Icon name="shutdown" size={32} />
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div>Are you sure you want to:</div>
          <Radio name="how" label="Sign out of SODA" checked={how === "signout"} onChange={() => setHow("signout")} />
          <Radio name="how" label="Restart SODA (reload)" checked={how === "restart"} onChange={() => setHow("restart")} />
          <Radio name="how" label="Close all windows and return to the logon screen" checked={how === "logon"} onChange={() => setHow("logon")} />
        </div>
      </div>
      <div className="dlg-buttons">
        <Button primary onClick={() => onOk(how)}>
          Yes
        </Button>
        <Button onClick={onClose}>No</Button>
      </div>
    </Dialog>
  );
}

function AboutDialog({ me, snap, onClose }: { me: Me; snap: Status["snapshot"]; onClose: () => void }) {
  return (
    <Dialog title="About SODA" onClose={onClose} width={400}>
      <div style={{ display: "flex", gap: 14 }}>
        <Icon name="soda" size={48} />
        <div className="kv">
          <span>Product</span>
          <b>SODA — SharePoint &amp; OneDrive Assessment</b>
          <span>Version</span>
          <span>0.1</span>
          <span>Signed in as</span>
          <span>
            {me.name} ({me.roles.includes("admin") ? "Admin" : "Reader"})
          </span>
          <span>Data</span>
          <span>{snap ? `Snapshot ${snap.scanId}` : "No scan yet"}</span>
          <span>Scanner</span>
          <span>{snap ? `${snap.coverage.authMode} · ${snap.coverage.identity}` : "—"}</span>
        </div>
      </div>
      <div className="dlg-buttons">
        <Button primary onClick={onClose}>
          OK
        </Button>
      </div>
    </Dialog>
  );
}

function KeysDialog({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["F5", "Refresh"],
    ["Ctrl+E", "Export the current list to CSV"],
    ["Alt+Left / Alt+Right", "Back / Forward"],
    ["Alt+F, Alt+V, Alt+G, Alt+H", "Open a menu"],
    ["↑ ↓ PgUp PgDn Home End", "Move through a list"],
    ["Enter or double-click", "Open the selected row"],
    ["Esc", "Close a dialog or menu"],
  ];
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose} width={420} >
      <table className="tbl">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <td>
                <b>{k}</b>
              </td>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="dlg-buttons">
        <Button primary onClick={onClose}>
          OK
        </Button>
      </div>
    </Dialog>
  );
}
