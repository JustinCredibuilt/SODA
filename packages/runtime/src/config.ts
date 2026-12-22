import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { Secret, SodaError } from "@soda/core";
import { loadSettingsFile, takeSecret } from "./env.ts";

const home = () => resolve(process.env.SODA_HOME ?? ".soda");

/**
 * All configuration comes from environment variables, plus soda.env for non-secret settings
 * (see env.ts). Validated once at start-up; the process exits on bad config.
 * Defaults give a fully local setup under ./.soda (SQLite + files + local queue).
 */
export const configSchema = z.object({
  home: z.string(),
  metaStore: z.enum(["sqlite", "azure-table"]),
  sqliteFile: z.string(),
  tableEndpoint: z.string().url().optional(),

  blobStore: z.enum(["fs", "azure-blob"]),
  fsRoot: z.string(),
  blobEndpoint: z.string().url().optional(),
  lakeContainer: z.string(),
  auditContainer: z.string().optional(),
  internalContainer: z.string().optional(),

  scanLauncher: z.enum(["local", "azure-queue"]),
  queueDir: z.string(),
  queueEndpoint: z.string().url().optional(),
  scanQueue: z.string(),

  /** Dev/test only: Azurite connection string; production uses managed identity. */
  storageConnectionString: z.instanceof(Secret).optional(),
  azureClientId: z.string().optional(),

  cacheDir: z.string(),
  tempDir: z.string(),
  duckdbMemory: z.string(),
  snapshotPollSeconds: z.coerce.number().int().min(0),

  // scanner
  /** Where scans read from. Never defaults to demo data: unset means "not configured". */
  source: z.enum(["graph", "synthetic"]).optional(),
  tenantId: z.string().optional(),
  tenantName: z.string().optional(),
  scannerClientId: z.string().optional(),
  scannerAuth: z.enum(["federated", "keyvault-sign", "windows-store", "certificate", "device-code"]),
  /** PEM file mounted by a secret store (Docker/Kubernetes secret, systemd credential). */
  certificatePath: z.string().optional(),
  /** PEM passed by the host's secret store as SODA_CERT_PEM. */
  certificatePem: z.instanceof(Secret).optional(),
  /** windows-store: which certificate in the Windows certificate store. */
  certificateThumbprint: z.string().optional(),
  keyVaultUri: z.string().url().optional(),
  scannerCertName: z.string(),
  syntheticItems: z.coerce.number().int().min(10),
  syntheticSeed: z.coerce.number().int(),
  syntheticGeneration: z.coerce.number().int().min(1),

  // api
  /** Address to listen on. Only this computer by default; the container images set 0.0.0.0. */
  host: z.string(),
  port: z.coerce.number().int(),
  /**
   * entra: SODA signs people in itself (MSAL in the browser).
   * easy-auth: Azure Container Apps signs them in before requests reach SODA, which then checks the token too.
   */
  authMethod: z.enum(["entra", "easy-auth"]),
  portalClientId: z.string().optional(),
  readerRole: z.string(),
  adminRole: z.string(),
  /** Local development only: accept requests without a token as this role. Never set in Azure. */
  devAuthRole: z.enum(["reader", "admin"]).optional(),
  /** Allow devAuthRole while listening beyond this computer (a container whose port is published on localhost only). */
  devAuthAllowNetwork: z.boolean(),
  /** Set to put SODA on your Tailscale network under this name, and only there. */
  tailscaleHostname: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, "SODA_TAILSCALE_HOSTNAME must be a short name like 'soda'").optional(),
  /** Folder that remembers this machine's Tailscale identity, or "mem:" to join as a new, temporary one each start. */
  tailscaleState: z.string(),
  tailscaleTag: z.string().regex(/^tag:[a-z][a-z0-9-]*$/, "SODA_TAILSCALE_TAG must look like tag:soda").optional(),
  /** Auth key or OAuth client secret; "file:/path" for a mounted secret. */
  tailscaleAuthKey: z.instanceof(Secret).optional(),
  /** Sign in with the host's own identity (Azure managed identity) instead of a key. */
  tailscaleClientId: z.string().optional(),
  tailscaleAudience: z.string().optional(),
  tailscaleBin: z.string(),
  staticDir: z.string().optional(),
  /** Optional audio file played at sign-in instead of the built-in chime (served at /startup-sound). */
  startupSoundFile: z.string().optional(),
});

export type SodaConfig = z.infer<typeof configSchema>;

export function loadConfig(overrides: Partial<SodaConfig> = {}): SodaConfig {
  const h = overrides.home ?? home();
  loadSettingsFile(h);
  const env = process.env;
  const raw = {
    home: h,
    metaStore: env.SODA_META_STORE ?? "sqlite",
    sqliteFile: env.SODA_SQLITE_FILE ?? resolve(h, "meta.db"),
    tableEndpoint: env.SODA_TABLE_ENDPOINT || undefined,
    blobStore: env.SODA_BLOB_STORE ?? "fs",
    fsRoot: env.SODA_FS_ROOT ?? resolve(h, "lake"),
    blobEndpoint: env.SODA_BLOB_ENDPOINT || undefined,
    lakeContainer: env.SODA_LAKE_CONTAINER ?? "soda-lake",
    auditContainer: env.SODA_AUDIT_CONTAINER || undefined,
    internalContainer: env.SODA_INTERNAL_CONTAINER || undefined,
    scanLauncher: env.SODA_SCAN_LAUNCHER ?? "local",
    queueDir: env.SODA_QUEUE_DIR ?? resolve(h, "queue"),
    queueEndpoint: env.SODA_QUEUE_ENDPOINT || undefined,
    scanQueue: env.SODA_SCAN_QUEUE ?? "scan-requests",
    storageConnectionString: takeSecret("SODA_STORAGE_CONNECTION_STRING"),
    azureClientId: env.AZURE_CLIENT_ID || undefined,
    cacheDir: env.SODA_SNAPSHOT_CACHE_DIR ?? resolve(h, "cache"),
    tempDir: env.SODA_TEMP_DIR ?? resolve(h, "work"),
    duckdbMemory: env.SODA_DUCKDB_MEMORY ?? "1200MB",
    snapshotPollSeconds: env.SODA_SNAPSHOT_POLL_SECONDS ?? 0,
    source: env.SODA_SOURCE || (env.GRAPH_CLIENT_ID ? "graph" : undefined),
    tenantId: id(env.ENTRA_TENANT_ID),
    tenantName: env.SODA_TENANT_NAME || undefined,
    scannerClientId: id(env.GRAPH_CLIENT_ID),
    scannerAuth: env.SODA_SCANNER_AUTH ?? "federated",
    certificatePath: env.SODA_CERT_PATH || undefined,
    certificatePem: takeSecret("SODA_CERT_PEM"),
    certificateThumbprint: env.SODA_CERT_THUMBPRINT || undefined,
    keyVaultUri: env.SODA_KEYVAULT_URI || undefined,
    scannerCertName: env.SODA_SCANNER_CERT_NAME || "soda-scanner",
    syntheticItems: env.SODA_SYNTHETIC_ITEMS ?? 50_000,
    syntheticSeed: env.SODA_SYNTHETIC_SEED ?? 42,
    syntheticGeneration: env.SODA_SYNTHETIC_GENERATION ?? 1,
    host: env.SODA_HOST || "127.0.0.1",
    port: env.PORT ?? 8080,
    authMethod: env.SODA_AUTH_METHOD || "entra",
    portalClientId: id(env.ENTRA_PORTAL_CLIENT_ID),
    readerRole: env.SODA_READER_ROLE ?? "SODA.Reader",
    adminRole: env.SODA_ADMIN_ROLE ?? "SODA.Admin",
    devAuthRole: env.SODA_DEV_AUTH_ROLE || undefined,
    devAuthAllowNetwork: env.SODA_DEV_AUTH_ALLOW_NETWORK === "true",
    tailscaleHostname: env.SODA_TAILSCALE_HOSTNAME?.trim().toLowerCase() || undefined,
    tailscaleState: env.SODA_TAILSCALE_STATE || resolve(h, "tailscale"),
    tailscaleTag: env.SODA_TAILSCALE_TAG || undefined,
    tailscaleAuthKey: takeSecret("TS_AUTHKEY"),
    tailscaleClientId: env.TS_CLIENT_ID || undefined,
    tailscaleAudience: env.TS_AUDIENCE || undefined,
    tailscaleBin: env.SODA_TAILSCALE_BIN || "/usr/local/bin",
    staticDir: env.SODA_STATIC_DIR || defaultStaticDir(),
    startupSoundFile: env.SODA_STARTUP_SOUND || undefined,
    ...overrides,
  };
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new SodaError("VALIDATION", `Invalid configuration: ${z.prettifyError(parsed.error)}`);
  const c = parsed.data;
  const azureNeeds: [boolean, string][] = [
    [c.metaStore === "azure-table" && !c.tableEndpoint && !c.storageConnectionString, "SODA_TABLE_ENDPOINT"],
    [c.blobStore === "azure-blob" && !c.blobEndpoint && !c.storageConnectionString, "SODA_BLOB_ENDPOINT"],
    [c.scanLauncher === "azure-queue" && !c.queueEndpoint && !c.storageConnectionString, "SODA_QUEUE_ENDPOINT"],
  ];
  const missing = azureNeeds.filter(([m]) => m).map(([, n]) => n);
  if (missing.length) throw new SodaError("VALIDATION", `Missing configuration: ${missing.join(", ")}`);
  if (c.authMethod === "easy-auth" && c.devAuthRole) throw new SodaError("VALIDATION", "SODA_AUTH_METHOD=easy-auth and SODA_DEV_AUTH_ROLE contradict each other: remove one");
  if (c.tailscaleHostname) {
    if (c.authMethod === "easy-auth") throw new SodaError("VALIDATION", "Easy Auth can't be used with Tailscale: it only covers Azure's public address, which Tailscale replaces. Use SODA_AUTH_METHOD=entra.");
    if (!!c.tailscaleClientId !== !!c.tailscaleAudience) throw new SodaError("VALIDATION", "TS_CLIENT_ID and TS_AUDIENCE go together (docs/tailscale.md)");
    if (c.tailscaleClientId && c.tailscaleAuthKey) throw new SodaError("VALIDATION", "Set either TS_AUTHKEY, or TS_CLIENT_ID and TS_AUDIENCE, not both");
    if (c.devAuthRole) throw new SodaError("VALIDATION", "Sign-in is off (SODA_DEV_AUTH_ROLE), which would let everyone on your Tailscale network in as " + c.devAuthRole + ". Set up Entra sign-in first.");
  }
  return c;
}

/** Entra IDs as Entra writes them in tokens: lower case, without stray spaces or quotes from a paste. */
const id = (v: string | undefined) => v?.trim().replace(/^["'{]+|["'}]+$/g, "").toLowerCase() || undefined;

/** The built web UI: next to the program when packaged, apps/web/dist when running from the repo. */
function defaultStaticDir(): string | undefined {
  const dirs = [resolve(dirname(process.argv[1] ?? "."), "public"), resolve(process.cwd(), "apps/web/dist")];
  return dirs.find((d) => existsSync(resolve(d, "index.html")));
}

export const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127\./.test(host);
