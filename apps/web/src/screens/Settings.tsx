import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Check, ErrorPanel, GroupBox, Loading, Tabs, TextField } from "../kit/controls.tsx";
import { Grid } from "../kit/Grid.tsx";
import { Icon } from "../kit/Icon.tsx";
import { playDing, playStartup, setSoundEnabled, soundEnabled, unlockAudio } from "../kit/sound.ts";
import { call, useOp } from "../lib/api.ts";
import { useApp, useExport, useStatus } from "../lib/app.tsx";
import { dateTime } from "../lib/format.ts";
import { setParams, useRoute } from "../lib/router.ts";
import { setShowLogonPref, showLogonPref } from "../Boot.tsx";
import { PageHead } from "./common.tsx";

interface SettingsData {
  staleDays: number;
  largeFileMb: number;
  inactiveSiteDays: number;
  departedNoSignInDays: number;
  snapshotsToKeep: number;
}

export function Settings() {
  const r = useRoute();
  const { isAdmin } = useApp();
  const tab = r.params.get("tab") ?? "thresholds";
  useExport(null);
  return (
    <>
      <PageHead icon="gear" title="Settings" />
      <Tabs
        tabs={[
          { id: "thresholds", label: "Thresholds" },
          { id: "desktop", label: "Desktop & sound" },
          ...(isAdmin ? [{ id: "audit", label: "Audit log" }] : []),
        ]}
        value={tab}
        onChange={(t) => setParams({ tab: t === "thresholds" ? undefined : t })}
        bodyStyle={{ minHeight: 320 }}
      >
        {tab === "thresholds" ? <Thresholds /> : null}
        {tab === "desktop" ? <DesktopPrefs /> : null}
        {tab === "audit" && isAdmin ? <Audit /> : null}
      </Tabs>
    </>
  );
}

function Thresholds() {
  const { isAdmin, message } = useApp();
  const qc = useQueryClient();
  const q = useOp<SettingsData>("settings.get");
  const [f, setF] = useState<Record<keyof SettingsData, string> | null>(null);
  const [busy, setBusy] = useState(false);
  useStatus(isAdmin ? "Changes apply to reports immediately." : "Only admins can change these.");
  useEffect(() => {
    if (q.data && !f) setF(Object.fromEntries(Object.entries(q.data).map(([k, v]) => [k, String(v)])) as Record<keyof SettingsData, string>);
  }, [q.data, f]);
  if (q.error) return <ErrorPanel error={q.error} />;
  if (!f || !q.data) return <Loading />;
  const dirty = Object.entries(f).some(([k, v]) => String(q.data![k as keyof SettingsData]) !== v);
  const row = (k: keyof SettingsData, label: string, unit: string, help: string) => (
    <>
      <label htmlFor={`s-${k}`}>{label}</label>
      <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <TextField id={`s-${k}`} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value.replace(/\D/g, "") })} disabled={!isAdmin} style={{ width: 70, textAlign: "right" }} inputMode="numeric" />
        {unit}
      </span>
      <span className="dim">{help}</span>
    </>
  );
  const save = async () => {
    setBusy(true);
    try {
      await call("settings.update", {}, Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Number(v)])));
      await qc.invalidateQueries();
      setF(null);
    } catch (e) {
      message({ title: "Settings", icon: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <GroupBox label="Report thresholds">
        <div style={{ display: "grid", gridTemplateColumns: "max-content max-content 1fr", gap: "8px 12px", alignItems: "center" }}>
          {row("staleDays", "Stale after", "days", "Files not modified for this long count as stale.")}
          {row("largeFileMb", "Large file", "MB", "Size that counts as a large file.")}
          {row("inactiveSiteDays", "Inactive site", "days", "No activity for this long.")}
          {row("departedNoSignInDays", "Departed user", "days", "Disabled, or no sign-in for this long.")}
          {row("snapshotsToKeep", "Keep snapshots", "scans", "Older snapshots are deleted after each scan.")}
        </div>
      </GroupBox>
      {isAdmin ? (
        <div className="dlg-buttons">
          <Button primary disabled={!dirty || busy} onClick={save}>
            Apply
          </Button>
          <Button disabled={!dirty || busy} onClick={() => setF(null)}>
            Cancel
          </Button>
        </div>
      ) : null}
    </>
  );
}

function DesktopPrefs() {
  const { config } = useApp();
  const [sound, setSound] = useState(soundEnabled());
  const [logon, setLogon] = useState(showLogonPref());
  useStatus("These settings are saved in this browser.");
  return (
    <>
      <GroupBox label="Sounds">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Icon name="speaker" size={32} />
          <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
            <Check
              label="Play sounds (startup chime and alerts)"
              checked={sound}
              onChange={(e) => {
                setSoundEnabled(e.target.checked);
                setSound(e.target.checked);
              }}
            />
            <span className="dim">Startup sound: {config.startupSound ? "custom file from the server (SODA_STARTUP_SOUND)" : "built-in SODA chime"}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <Button
              icon="speaker"
              disabled={!sound}
              onClick={() => {
                unlockAudio();
                void playStartup(config.startupSound ? "/startup-sound" : null);
              }}
            >
              Startup
            </Button>
            <Button
              disabled={!sound}
              onClick={() => {
                unlockAudio();
                playDing();
              }}
            >
              Alert
            </Button>
          </div>
        </div>
      </GroupBox>
      <GroupBox label="Startup">
        <Check
          label="Show the logon screen when SODA starts"
          checked={logon}
          onChange={(e) => {
            setShowLogonPref(e.target.checked);
            setLogon(e.target.checked);
          }}
        />
        <div className="dim" style={{ marginTop: 6 }}>
          When it&rsquo;s off and you&rsquo;re already signed in, SODA opens straight to the desktop. Browsers may then block the startup sound until you click something.
        </div>
      </GroupBox>
    </>
  );
}

interface AuditRow {
  at: string;
  actor: string;
  via: string;
  action: string;
  target: string | null;
  details?: unknown;
}
function Audit() {
  const q = useOp<{ items: AuditRow[] }>("audit.list", { limit: 500 });
  const [sel, setSel] = useState<number | null>(null);
  const rows = q.data?.items ?? [];
  useStatus(`${rows.length} event(s)`);
  return (
    <Grid
      id="audit"
      columns={[
        { key: "at", label: "When", width: 120, render: (a) => dateTime(a.at) },
        { key: "action", label: "Action", width: 140 },
        { key: "actor", label: "Who", width: 170 },
        { key: "via", label: "Via", width: 50 },
        { key: "target", label: "Target", width: 190 },
        { key: "details", label: "Details", fill: true, render: (a) => <span className="dim">{a.details ? JSON.stringify(a.details) : ""}</span> },
      ]}
      rows={rows.map((a, i) => ({ ...a, _i: i }))}
      rowKey={(a) => a._i}
      icon={() => "doc"}
      selected={sel}
      onSelect={(a) => setSel(a._i)}
      loading={q.isFetching}
      empty="No audit events yet."
    />
  );
}
