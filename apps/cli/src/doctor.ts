import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createScannerAuth, createRuntime, isLoopback, settingsFilePath, type SodaConfig } from "@soda/runtime";
import { redact } from "@soda/core";

type Level = "ok" | "warn" | "fail";
export interface Check {
  level: Level;
  name: string;
  detail: string;
}

/** `soda doctor`: what's configured and what's missing, without ever printing a secret. */
export async function doctor(o: { connect?: boolean }): Promise<Check[]> {
  const out: Check[] = [];
  const add = (level: Level, name: string, detail: string) => void out.push({ level, name, detail: redact(detail) });
  const rt = createRuntime({ component: "doctor" });
  const c = rt.config;
  try {
    const file = settingsFilePath(c.home);
    add("ok", "Data folder", c.home);
    add(existsSync(file) ? "ok" : "warn", "Settings file", existsSync(file) ? file : `none at ${file} (using environment variables only)`);

    // Sign-in
    if (c.devAuthRole) add(isLoopback(c.host) ? "ok" : "warn", "Sign-in", isLoopback(c.host) ? `off: this computer only, everyone is ${c.devAuthRole}` : `OFF while listening on ${c.host}: anyone who can reach the port is ${c.devAuthRole}`);
    else if (c.tenantId && c.portalClientId) add("ok", "Sign-in", c.authMethod === "easy-auth" ? `Azure Easy Auth, checked again by SODA, tenant ${c.tenantId}` : `Microsoft Entra ID, tenant ${c.tenantId}`);
    else add("fail", "Sign-in", "not set: ENTRA_TENANT_ID and ENTRA_PORTAL_CLIENT_ID for Entra, or SODA_DEV_AUTH_ROLE for this computer only");
    if (c.tailscaleHostname) {
      const saved = c.tailscaleState !== "mem:" && existsSync(join(c.tailscaleState, "tailscaled.state"));
      const how = c.tailscaleClientId ? "signs in with this host's own identity" : c.tailscaleAuthKey ? "signs in with TS_AUTHKEY" : saved ? "already signed in" : null;
      add(how ? "ok" : "fail", "Tailscale", how ? `only reachable as ${c.tailscaleHostname} on your tailnet; ${how}` : "not signed in: set TS_AUTHKEY, or TS_CLIENT_ID and TS_AUDIENCE");
    }
    add(c.staticDir ? "ok" : "warn", "Web UI", c.staticDir ?? "not built (pnpm --filter @soda/web build)");

    // Scanner
    if (c.source === "synthetic") add("warn", "Scanner", "demo data (SODA_SOURCE=synthetic)");
    else if (!c.source) add("fail", "Scanner", "no tenant set: GRAPH_CLIENT_ID, ENTRA_TENANT_ID, SODA_TENANT_NAME");
    else {
      if (!c.tenantName) add("fail", "Tenant name", "SODA_TENANT_NAME isn't set (contoso, as in contoso.sharepoint.com)");
      const where = credentialSource(c);
      add(where.level, "Scanner credential", where.detail);
      if (o.connect && where.level !== "fail") await connect(c, add);
    }

    const current = await rt.meta.getState("current_scan_id");
    add(current ? "ok" : "warn", "Data", current ? `showing scan ${current.value}` : "no scan yet");
  } finally {
    await rt.close();
  }
  return out;
}

function credentialSource(c: SodaConfig): { level: Level; detail: string } {
  switch (c.scannerAuth) {
    case "federated":
      return { level: "ok", detail: "Azure managed identity (nothing stored)" };
    case "keyvault-sign":
      return c.keyVaultUri ? { level: "ok", detail: `key stays in ${c.keyVaultUri}` } : { level: "fail", detail: "SODA_KEYVAULT_URI isn't set" };
    case "windows-store":
      return c.certificateThumbprint ? { level: "ok", detail: `Windows certificate store, ${c.certificateThumbprint}` } : { level: "fail", detail: "SODA_CERT_THUMBPRINT isn't set" };
    case "device-code":
      return { level: "warn", detail: "signs in as a person: only sees what that person can open" };
    case "certificate": {
      if (c.certificatePem) return { level: "ok", detail: "SODA_CERT_PEM from the environment (held in memory)" };
      if (!c.certificatePath) return { level: "fail", detail: "neither SODA_CERT_PEM nor SODA_CERT_PATH is set" };
      if (!existsSync(c.certificatePath)) return { level: "fail", detail: `${c.certificatePath} doesn't exist` };
      const mounted = /^\/run\//.test(c.certificatePath);
      if (!mounted) return { level: "warn", detail: `private key is an ordinary file (${c.certificatePath}). ${process.platform === "win32" ? "Use SODA_SCANNER_AUTH=windows-store instead" : "Use a mounted secret instead"}: docs/credentials.md` };
      const open = (statSync(c.certificatePath).mode & 0o007) !== 0;
      return open ? { level: "warn", detail: `${c.certificatePath} is readable by every user` } : { level: "ok", detail: `mounted secret ${c.certificatePath}` };
    }
  }
}

const graphRoles = ["Sites.Read.All", "Files.Read.All", "User.Read.All", "GroupMember.Read.All"];

/** Really signs in, and compares the permissions in the tokens with what each scan depth needs. */
async function connect(c: SodaConfig, add: (l: Level, n: string, d: string) => void) {
  const auth = createScannerAuth(c);
  const rolesOf = async (resource: string): Promise<string[]> => {
    const claims = JSON.parse(Buffer.from((await auth.getToken(resource)).split(".")[1] ?? "", "base64url").toString("utf8")) as { roles?: string[]; scp?: string };
    return claims.roles ?? claims.scp?.split(" ") ?? [];
  };
  try {
    const roles = await rolesOf("https://graph.microsoft.com");
    const missing = graphRoles.filter((r) => !roles.includes(r));
    add(missing.length ? "fail" : "ok", "Microsoft Graph", missing.length ? `signed in, but these permissions are missing: ${missing.join(", ")}` : "signed in, permissions granted");
  } catch (e) {
    return add("fail", "Microsoft Graph", e instanceof Error ? e.message.split("\n")[0]! : String(e));
  }
  if (!c.tenantName) return;
  try {
    const roles = await rolesOf(`https://${c.tenantName}.sharepoint.com`);
    const ok = roles.includes("Sites.FullControl.All");
    add(ok ? "ok" : "warn", "SharePoint", ok ? "signed in, permission scans available" : "signed in, but without Sites.FullControl.All: storage scans work, permission scans don't");
  } catch (e) {
    add("warn", "SharePoint", e instanceof Error ? e.message.split("\n")[0]! : String(e));
  }
}
