import { createContext, useContext, useEffect, type ReactNode } from "react";
import type { Params } from "./api.ts";
import type { AuthConfig } from "./auth.ts";

export interface Me {
  id: string;
  name: string;
  roles: string[];
}

/** `tab` opens the window on that tab (general, access or sharing). */
export type PropsTarget = { type: "site" | "item"; key: number; title?: string; tab?: string };

export interface AppApi {
  me: Me;
  config: AuthConfig;
  isAdmin: boolean;
  openProps: (t: PropsTarget) => void;
  message: (m: { title?: string; icon?: "info" | "warn" | "error"; text: ReactNode }) => void;
  setStatus: (text: string) => void;
  setExport: (e: { op: string; params: Params } | null) => void;
  newScan: () => void;
}

export const AppCtx = createContext<AppApi | null>(null);
export function useApp(): AppApi {
  const a = useContext(AppCtx);
  if (!a) throw new Error("useApp outside provider");
  return a;
}

/** Screens call this to set the status bar text ("12 object(s)"). */
export function useStatus(text: string) {
  const { setStatus } = useApp();
  useEffect(() => setStatus(text), [text, setStatus]);
}

/** Screens call this to say what File → Export / the toolbar's Export button downloads. */
export function useExport(op: string | null, params: Params = {}) {
  const { setExport } = useApp();
  const key = JSON.stringify(params);
  useEffect(() => {
    setExport(op ? { op, params: JSON.parse(key) as Params } : null);
    return () => setExport(null);
  }, [op, key, setExport]);
}
