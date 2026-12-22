import type { IPublicClientApplication, AccountInfo } from "@azure/msal-browser";

export interface AuthConfig {
  /**
   * "dev": the API accepts requests without a token (local only). "entra": sign in here with Microsoft Entra ID.
   * "easy-auth": Azure signed the person in before this page loaded, and recognises the browser by a cookie.
   */
  mode: "dev" | "entra" | "easy-auth";
  tenantId?: string;
  clientId?: string;
  /** Server has a custom startup sound at /startup-sound. */
  startupSound?: boolean;
}

let config: AuthConfig = { mode: "dev" };
let msal: IPublicClientApplication | null = null;

const scopes = () => [`api://${config.clientId}/access_as_user`];

export async function loadConfig(): Promise<AuthConfig> {
  const r = await fetch("/auth-config", { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`Couldn't reach the SODA server (HTTP ${r.status}).`);
  config = (await r.json()) as AuthConfig;
  if (config.mode === "entra") {
    if (!config.clientId || !config.tenantId) throw new Error("Sign-in isn't configured on the server (ENTRA_TENANT_ID / ENTRA_PORTAL_CLIENT_ID).");
    // Loaded only when needed, so local/dev use doesn't download MSAL.
    const { createStandardPublicClientApplication } = await import("@azure/msal-browser");
    const pca = await createStandardPublicClientApplication({
      auth: { clientId: config.clientId, authority: `https://login.microsoftonline.com/${config.tenantId}`, redirectUri: `${location.origin}/blank.html` },
      cache: { cacheLocation: "sessionStorage" },
    });
    msal = pca;
    const result = await pca.handleRedirectPromise().catch(() => null);
    if (result?.account) pca.setActiveAccount(result.account);
  }
  return config;
}

export const getConfig = () => config;

export function currentAccount(): AccountInfo | null {
  if (!msal) return null;
  return msal.getActiveAccount() ?? msal.getAllAccounts()[0] ?? null;
}

/** Interactive sign-in. Popup keeps the page (and the click that allows sound); redirect if popups are blocked. */
export async function signIn(): Promise<void> {
  if (!msal) return;
  try {
    const r = await msal.loginPopup({ scopes: scopes(), prompt: "select_account" });
    msal.setActiveAccount(r.account);
  } catch (e) {
    const code = (e as { errorCode?: string }).errorCode ?? "";
    if (code === "popup_window_error" || code === "empty_window_error") {
      await msal.loginRedirect({ scopes: scopes(), redirectUri: `${location.origin}/` });
      return;
    }
    throw e;
  }
}

let renewing: Promise<void> | null = null;

/** Go to another page and never return: callers stay "busy" until the browser gets there. */
function leave(url: string): Promise<never> {
  location.assign(url);
  return new Promise(() => undefined);
}

/** fetch with whatever proves who's signed in. */
export async function authFetch(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  if (config.mode !== "easy-auth") {
    const token = await getToken();
    return fetch(path, { ...init, headers: { ...init.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  }
  // x-soda-ui: other sites can't add it, so the server knows this isn't a request they started.
  const send = () => fetch(path, { ...init, headers: { ...init.headers, "x-soda-ui": "1" }, redirect: "manual" });
  const ended = (r: Response) => r.type === "opaqueredirect" || r.status === 401; // redirect = Azure wants a new sign-in
  const r = await send();
  if (!ended(r)) return r;
  // SODA's token lasts about an hour, Azure's session longer: renew quietly, and sign in again only if that fails.
  const renewed = await refreshToken().then(send, () => null);
  if (renewed && !ended(renewed)) return renewed;
  const last = renewed ?? r;
  if (last.status === 401 && recentlySignedIn()) return last; // a fresh sign-in is refused too: show why instead of looping
  return leave(`/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent(location.pathname + location.search)}`);
}

/** Stops a sign-in loop if the server keeps refusing. */
function recentlySignedIn(): boolean {
  const last = Number(sessionStorage.getItem("soda.signin") ?? 0);
  sessionStorage.setItem("soda.signin", String(Date.now()));
  return Date.now() - last < 60_000;
}

export async function getToken(): Promise<string | null> {
  if (!msal) return null;
  const account = currentAccount();
  if (!account) throw new Error("Not signed in");
  try {
    return (await msal.acquireTokenSilent({ scopes: scopes(), account })).accessToken;
  } catch {
    return (await msal.acquireTokenPopup({ scopes: scopes(), account })).accessToken;
  }
}

/** Replace the remembered token with a new one, e.g. after a role or the app registration changed. */
export async function refreshToken(): Promise<void> {
  if (config.mode === "easy-auth") {
    renewing ??= fetch("/.auth/refresh", { redirect: "manual" })
      .then((r) => {
        if (!r.ok) throw new Error("Your sign-in has ended.");
      })
      .finally(() => (renewing = null));
    return renewing;
  }
  const account = currentAccount();
  if (msal && account) await msal.acquireTokenSilent({ scopes: scopes(), account, forceRefresh: true });
}

export async function signOut(): Promise<void> {
  if (config.mode === "easy-auth") return leave("/.auth/logout");
  if (!msal) return;
  const account = currentAccount();
  await msal.clearCache(account ? { account } : undefined);
}
