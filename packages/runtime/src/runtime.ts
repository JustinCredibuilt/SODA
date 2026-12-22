import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { hostname, userInfo } from "node:os";
import { DefaultAzureCredential, ManagedIdentityCredential, type TokenCredential } from "@azure/identity";
import { SodaError, createLogger, type BlobStore, type Caller, type Logger, type MetaStore, type Role, type ScanLauncher, type ScannerAuth } from "@soda/core";
import {
  AzureBlobStore,
  AzureQueueLauncher,
  AzureTableMetaStore,
  DuckDbQueryStore,
  FsBlobStore,
  LocalScanLauncher,
  SqliteMetaStore,
  certificateScannerAuth,
  deviceCodeScannerAuth,
  federatedScannerAuth,
  keyVaultSignScannerAuth,
  windowsStoreScannerAuth,
} from "@soda/adapters";
import { GraphTenantSource, SyntheticTenantSource, type TenantSource } from "@soda/scanner";
import { ChangeLogs, SnapshotManager, SodaService } from "@soda/service";
import { loadConfig, type SodaConfig } from "./config.ts";

export interface Runtime {
  config: SodaConfig;
  logger: Logger;
  meta: MetaStore;
  blobs: BlobStore;
  launcher: ScanLauncher;
  queries: DuckDbQueryStore;
  snapshots: SnapshotManager;
  service: SodaService;
  /** Lazily built — only the scanner needs Microsoft 365 credentials. */
  source(): TenantSource;
  close(): Promise<void>;
}

/** Wire adapters from configuration. The only place that knows which cloud we're on. */
export function createRuntime(opts: { config?: Partial<SodaConfig>; component: string; logger?: Logger } ): Runtime {
  const config = loadConfig(opts.config);
  const logger = opts.logger ?? createLogger({ component: opts.component });
  // The data folder lists your tenant's files and permissions: owner-only where the OS supports it.
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  for (const d of [config.cacheDir, config.tempDir]) mkdirSync(d, { recursive: true, mode: 0o700 });

  let azureCred: TokenCredential | undefined;
  const cred = () => (azureCred ??= config.azureClientId ? new ManagedIdentityCredential({ clientId: config.azureClientId }) : new DefaultAzureCredential());
  const cs = config.storageConnectionString?.reveal();

  const meta: MetaStore =
    config.metaStore === "azure-table"
      ? new AzureTableMetaStore({ endpoint: config.tableEndpoint, credential: cs ? undefined : cred(), connectionString: cs, createTables: !!cs })
      : new SqliteMetaStore(config.sqliteFile);

  const blobs: BlobStore =
    config.blobStore === "azure-blob"
      ? new AzureBlobStore({ endpoint: config.blobEndpoint, credential: cs ? undefined : cred(), connectionString: cs, container: config.lakeContainer, auditContainer: config.auditContainer, createContainers: !!cs })
      : new FsBlobStore(config.fsRoot);

  const launcher: ScanLauncher =
    config.scanLauncher === "azure-queue"
      ? new AzureQueueLauncher({ endpoint: config.queueEndpoint, credential: cs ? undefined : cred(), connectionString: cs, queue: config.scanQueue, createQueue: !!cs })
      : new LocalScanLauncher(config.queueDir);

  const queries = new DuckDbQueryStore({ memoryLimit: config.duckdbMemory, tempDir: config.tempDir });
  const snapshots = new SnapshotManager({ meta, blobs, queries, cacheDir: config.cacheDir, logger, pollSeconds: config.snapshotPollSeconds });
  const changeLogs = new ChangeLogs({ blobs, queries, dir: join(config.tempDir, "changes"), logger });
  const service = new SodaService({ meta, blobs, queries, launcher, snapshots, changeLogs, logger });

  let src: TenantSource | undefined;
  const source = () => (src ??= buildSource(config, logger));

  return {
    config,
    logger,
    meta,
    blobs,
    launcher,
    queries,
    snapshots,
    service,
    source,
    async close() {
      await queries.close();
      await meta.close?.();
    },
  };
}

function buildSource(c: SodaConfig, logger: Logger): TenantSource {
  if (c.source === "synthetic") {
    return new SyntheticTenantSource({ items: c.syntheticItems, seed: c.syntheticSeed, generation: c.syntheticGeneration });
  }
  if (!c.source)
    throw new SodaError(
      "VALIDATION",
      "No Microsoft 365 tenant is configured for scanning. Set ENTRA_TENANT_ID, GRAPH_CLIENT_ID, SODA_TENANT_NAME and SODA_SCANNER_AUTH (see docs/entra-setup.md). For demo data instead, use --synthetic or SODA_SOURCE=synthetic, ideally with a separate SODA_HOME.",
    );
  return new GraphTenantSource({ auth: createScannerAuth(c), logger, tenantName: c.tenantName ?? "tenant" });
}

/** The scanner's sign-in to Microsoft 365, as configured by SODA_SCANNER_AUTH. */
export function createScannerAuth(c: SodaConfig): ScannerAuth {
  if (!c.tenantId || !c.scannerClientId) throw new SodaError("VALIDATION", "Graph scans need ENTRA_TENANT_ID and GRAPH_CLIENT_ID");
  switch (c.scannerAuth) {
    case "federated":
      return federatedScannerAuth({ tenantId: c.tenantId, scannerClientId: c.scannerClientId, managedIdentityClientId: c.azureClientId });
    case "keyvault-sign":
      if (!c.keyVaultUri) throw new SodaError("VALIDATION", "keyvault-sign needs SODA_KEYVAULT_URI");
      return keyVaultSignScannerAuth({ tenantId: c.tenantId, scannerClientId: c.scannerClientId, vaultUri: c.keyVaultUri, certName: c.scannerCertName, managedIdentityClientId: c.azureClientId });
    case "windows-store":
      if (process.platform !== "win32") throw new SodaError("VALIDATION", "windows-store sign-in only works on Windows");
      if (!c.certificateThumbprint) throw new SodaError("VALIDATION", "windows-store needs SODA_CERT_THUMBPRINT");
      return windowsStoreScannerAuth({ tenantId: c.tenantId, scannerClientId: c.scannerClientId, thumbprint: c.certificateThumbprint });
    case "certificate":
      if (!c.certificatePem && !c.certificatePath) throw new SodaError("VALIDATION", "certificate sign-in needs SODA_CERT_PEM from your host's secret store, or SODA_CERT_PATH pointing to a mounted secret (see docs/credentials.md)");
      return certificateScannerAuth({ tenantId: c.tenantId, scannerClientId: c.scannerClientId, certificatePath: c.certificatePath, pem: c.certificatePem });
    case "device-code":
      return deviceCodeScannerAuth({ tenantId: c.tenantId, clientId: c.scannerClientId });
  }
}

/** Caller for local tools (CLI, stdio MCP). Role comes from SODA_LOCAL_ROLE (default admin). */
export function localCaller(via: "cli" | "mcp"): Caller {
  const role = (process.env.SODA_LOCAL_ROLE as Role | undefined) ?? "admin";
  let user = "local";
  try {
    user = userInfo().username;
  } catch {
    /* containers without a passwd entry */
  }
  return { id: `${via}:${user}@${hostname()}`, displayName: user, roles: new Set<Role>([role]), via };
}
