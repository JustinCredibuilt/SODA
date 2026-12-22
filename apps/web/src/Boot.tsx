import { useEffect, useState } from "react";
import { Icon } from "./kit/Icon.tsx";
import { Button, Check, MessageBox, Radio, TextField, Dialog } from "./kit/controls.tsx";
import { playDing, playStartup, unlockAudio } from "./kit/sound.ts";
import { me as fetchMe, ApiError } from "./lib/api.ts";
import { currentAccount, loadConfig, refreshToken, signIn, signOut, type AuthConfig } from "./lib/auth.ts";
import type { Me } from "./lib/app.tsx";
import { Desktop } from "./Desktop.tsx";

const LOGON_PREF = "soda.logonScreen";
export const showLogonPref = () => {
  try {
    return localStorage.getItem(LOGON_PREF) !== "off";
  } catch {
    return true;
  }
};
export const setShowLogonPref = (on: boolean) => {
  try {
    localStorage.setItem(LOGON_PREF, on ? "on" : "off");
  } catch {
    /* ignore */
  }
};

type Phase = { k: "loading" } | { k: "fatal"; msg: string } | { k: "logon"; config: AuthConfig } | { k: "desktop"; config: AuthConfig; me: Me } | { k: "off"; config: AuthConfig };

/** Start-up: load config → logon dialog → desktop. Also handles sign-out ("shut down"). */
export function Boot() {
  const [phase, setPhase] = useState<Phase>({ k: "loading" });

  useEffect(() => {
    loadConfig()
      .then(async (config) => {
        const signedIn = config.mode !== "entra" || !!currentAccount();
        if (signedIn && !showLogonPref()) {
          try {
            const me = await fetchMe();
            setPhase({ k: "desktop", config, me });
            void playStartup(config.startupSound ? "/startup-sound" : null);
            return;
          } catch {
            /* fall through to the logon dialog */
          }
        }
        setPhase({ k: "logon", config });
      })
      .catch((e: unknown) => setPhase({ k: "fatal", msg: e instanceof Error ? e.message : String(e) }));
  }, []);

  if (phase.k === "loading")
    return (
      <div className="logon-shield">
        <span style={{ color: "#fff", display: "flex", gap: 8, alignItems: "center" }}>
          <Icon name="soda" size={32} /> Starting SODA…
        </span>
      </div>
    );
  if (phase.k === "fatal")
    return (
      <div className="logon-shield">
        <MessageBox title="SODA" icon="error" text={phase.msg} onClose={() => location.reload()} buttons={[{ label: "Retry", primary: true, onClick: () => location.reload() }]} />
      </div>
    );
  if (phase.k === "off")
    return (
      <div className="safe-off" onClick={() => setPhase({ k: "logon", config: phase.config })} role="button" tabIndex={0}>
        <div>
          It&rsquo;s now safe to close this tab.
          <div style={{ fontSize: 11, fontWeight: 400, color: "#808080", marginTop: 18 }}>Click anywhere to sign in again.</div>
        </div>
      </div>
    );
  if (phase.k === "logon") return <Logon config={phase.config} onIn={(me) => setPhase({ k: "desktop", config: phase.config, me })} />;
  return (
    <Desktop
      me={phase.me}
      config={phase.config}
      onShutDown={async (how) => {
        if (how === "restart") return location.reload();
        if (how === "signout") {
          await signOut();
          setPhase({ k: "off", config: phase.config });
        } else setPhase({ k: "logon", config: phase.config });
      }}
    />
  );
}

function Logon({ config, onIn }: { config: AuthConfig; onIn: (me: Me) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showNext, setShowNext] = useState(showLogonPref());
  const account = currentAccount();
  const user = config.mode === "dev" ? "Developer (local)" : config.mode === "easy-auth" ? "Signed in with Microsoft" : (account?.username ?? "");

  const ok = async () => {
    unlockAudio(); // inside the click, so the browser allows the startup sound
    setBusy(true);
    try {
      if (config.mode === "entra" && !currentAccount()) await signIn();
      const me = await fetchMe().catch(async (e: unknown) => {
        // Tokens are remembered for over an hour, so this one may predate a role or settings change.
        if (config.mode === "dev" || !(e instanceof ApiError) || (e.status !== 401 && e.status !== 403)) throw e;
        await refreshToken().catch(() => {
          throw e;
        });
        return fetchMe();
      });
      setShowLogonPref(showNext);
      onIn(me);
      void playStartup(config.startupSound ? "/startup-sound" : null);
    } catch (e) {
      playDing();
      setError(e instanceof ApiError && e.code === "FORBIDDEN" ? "Your account isn't assigned a SODA role. Ask an administrator to add you to the SODA Readers or SODA Admins group." : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="logon-shield">
      <Dialog title="Welcome to SODA" onClose={() => undefined} width={420}>
        <div style={{ display: "flex", gap: 14 }}>
          <Icon name="key" size={32} />
          <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
            <div>{config.mode === "dev" ? "Developer mode. This server lets anyone in without signing in. Never run it this way in Azure." : config.mode === "easy-auth" ? "You're signed in with your Microsoft work account. Press OK to open SODA." : "Sign in with your Microsoft work account to open SODA."}</div>
            <label style={{ display: "grid", gridTemplateColumns: "80px 1fr", alignItems: "center", gap: 6 }}>
              <span>
                <span className="u">U</span>ser name:
              </span>
              <TextField value={user} placeholder="You'll choose an account" readOnly />
            </label>
            {config.mode !== "dev" ? (
              <div style={{ display: "grid", gridTemplateColumns: "80px 1fr", alignItems: "center", gap: 6 }}>
                <span>Method:</span>
                <Radio label="Microsoft Entra ID" checked readOnly name="m" />
              </div>
            ) : null}
            <Check label="Show this screen when SODA starts" checked={showNext} onChange={(e) => setShowNext(e.target.checked)} />
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <Button primary onClick={ok} disabled={busy} autoFocus>
              {busy ? "Wait…" : "OK"}
            </Button>
            {config.mode === "entra" && account ? (
              <Button
                onClick={async () => {
                  await signOut();
                  location.reload();
                }}
              >
                Switch…
              </Button>
            ) : null}
          </div>
        </div>
      </Dialog>
      {error ? <MessageBox title="Sign in" icon="error" text={error} onClose={() => setError(null)} /> : null}
    </div>
  );
}
