import { useSyncExternalStore } from "react";

/** Tiny router: the path picks the screen, query parameters hold filter state (so views are linkable). */
export interface Route {
  path: string;
  parts: string[];
  params: URLSearchParams;
}

let current = parse();
const listeners = new Set<() => void>();

function parse(): Route {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  return { path, parts: path.split("/").filter(Boolean), params: new URLSearchParams(location.search) };
}
function emit() {
  current = parse();
  listeners.forEach((l) => l());
}
window.addEventListener("popstate", emit);

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === location.pathname + location.search) return;
  history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  emit();
}

/** Update query parameters on the current path. `undefined`/""/false removes a key. */
export function setParams(patch: Record<string, string | number | boolean | undefined | null>, opts: { replace?: boolean } = { replace: true }) {
  const p = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || v === "" || v === false) p.delete(k);
    else p.set(k, String(v));
  }
  const s = p.toString();
  navigate(location.pathname + (s ? `?${s}` : ""), opts);
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** Where a user or group opens: People for accounts, Groups for groups and the Everyone claims. */
export function principalHref(p: { kind: string; principal_key: number }): string {
  return href(isGroup(p.kind) ? "/groups" : "/people", { p: p.principal_key });
}
export function isGroup(kind: string): boolean {
  return kind === "group_m365" || kind === "group_security" || kind === "sp_group" || kind === "claim";
}

export function href(path: string, params: Record<string, string | number | boolean | undefined | null> = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "" && v !== false) p.set(k, String(v));
  const s = p.toString();
  return path + (s ? `?${s}` : "");
}
