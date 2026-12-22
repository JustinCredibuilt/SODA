# Settings

SODA reads its settings from environment variables and from a file called `soda.env`. If a setting is in both, the environment variable wins.

`soda init` creates `soda.env` in the data folder, with the common settings explained. SODA won't start if the file contains a secret; see [Scanner credential](credentials.md).

The Azure template sets everything itself. Change its [parameters](install/azure.md#2-fill-in-the-parameters) instead.

## Microsoft 365

| Setting | Default | |
|---|---|---|
| `ENTRA_TENANT_ID` | – | Directory (tenant) ID. Must be the ID, not a domain name |
| `GRAPH_CLIENT_ID` | – | SODA Scanner's client ID |
| `SODA_TENANT_NAME` | – | `contoso`, as in `contoso.sharepoint.com` |
| `SODA_SCANNER_AUTH` | `federated` | How the scanner signs in: `windows-store`, `certificate`, `keyvault-sign`, `federated` or `device-code`. See [Scanner credential](credentials.md) |
| `SODA_CERT_THUMBPRINT` | – | For `windows-store`: the certificate's thumbprint |
| `SODA_CERT_PATH` | – | For `certificate`: path of a mounted PEM file with the certificate and key |
| `SODA_CERT_PEM` | – | For `certificate`: the PEM itself, or its base64. **Secret:** environment variable only |
| `SODA_KEYVAULT_URI` | – | For `keyvault-sign`: `https://<vault>.vault.azure.net` |
| `SODA_SCANNER_CERT_NAME` | `soda-scanner` | For `keyvault-sign`: the certificate's name |

## Sign-in

| Setting | Default | |
|---|---|---|
| `ENTRA_PORTAL_CLIENT_ID` | – | SODA Portal's client ID |
| `SODA_AUTH_METHOD` | `entra` | `entra`, or `easy-auth` on [Azure Container Apps](easy-auth.md) |
| `SODA_READER_ROLE`, `SODA_ADMIN_ROLE` | `SODA.Reader`, `SODA.Admin` | App role values on SODA Portal |
| `SODA_DEV_AUTH_ROLE` | – | `admin` or `reader`: turns sign-in off and gives everyone that role. Only works when SODA listens on its own computer |

## Scheduled scans

`soda start` runs these. Leave both schedules empty to scan only on request.

| Setting | Default | |
|---|---|---|
| `SODA_SCAN_SCHEDULE` | – | When to scan for changes |
| `SODA_FULL_SCAN_SCHEDULE` | – | When to read everything again |
| `SODA_SCAN_DEPTH` | `structure,content` | What to read. Add `permissions` to include access and sharing links |
| `SODA_SCAN_TIMEZONE` | The computer's | For example `America/Edmonton`. Containers use UTC by default |

Schedules are cron expressions: minute, hour, day of the month, month, day of the week.

```ini
SODA_SCAN_SCHEDULE=0 2 * * *
SODA_FULL_SCAN_SCHEDULE=0 3 1 * *
SODA_SCAN_DEPTH=structure,content,permissions
SODA_SCAN_TIMEZONE=America/Edmonton
```

This scans for changes every night at 2:00 and does a full scan at 3:00 on the first of each month. If the computer is asleep at the time, the scan starts when it wakes. If SODA isn't running, that scan is skipped.

## Tailscale

See [Tailscale](tailscale.md).

| Setting | Default | |
|---|---|---|
| `SODA_TAILSCALE_HOSTNAME` | – | Turns Tailscale on and names the machine, for example `soda` |
| `TS_AUTHKEY` | – | Auth key or OAuth client secret, or `file:/path` to a mounted one. **Secret:** environment variable only |
| `TS_CLIENT_ID`, `TS_AUDIENCE` | – | Sign in with the host's own identity instead of a key |
| `SODA_TAILSCALE_TAG` | `tag:soda` with an OAuth client or host identity | Auth keys carry their own tag |
| `SODA_TAILSCALE_STATE` | `tailscale` in the data folder | `mem:` joins as a new, temporary machine at each start |

## Server

| Setting | Default | |
|---|---|---|
| `SODA_HOME` | See below | Data folder. Environment variable only |
| `SODA_ENV_FILE` | `soda.env` in the data folder | Settings file. Environment variable only |
| `PORT` | `8080` | Port to listen on |
| `SODA_HOST` | `127.0.0.1` | Address to listen on. The container images use `0.0.0.0` |
| `SODA_DUCKDB_MEMORY` | `1200MB` | Memory for queries and scans |
| `SODA_TEMP_DIR` | `work` in the data folder | Working space during scans |
| `SODA_LOG_LEVEL` | `info`, or `warn` for one-off commands | `debug`, `info`, `warn` or `error` |
| `SODA_STARTUP_SOUND` | – | Audio file to play at sign-in instead of the built-in chime. Anyone who can open the address can download it |
| `SODA_LOCAL_ROLE` | `admin`; `reader` for `soda mcp` | Role for the command line and local AI assistants |

Default data folder:

| Installation | Folder |
|---|---|
| Windows package | `%LOCALAPPDATA%\SODA` |
| Linux package | `~/.local/share/soda`, or `/var/lib/soda` as a service |
| Container | `/data` |
| From source | `.soda` in the current folder |

## Demo data

| Setting | Default | |
|---|---|---|
| `SODA_SOURCE` | `graph` when `GRAPH_CLIENT_ID` is set | `synthetic` scans an invented tenant |
| `SODA_SYNTHETIC_ITEMS` | `50000` | How many files and folders to invent |

SODA won't put a demo scan on top of a real tenant's data. Use a separate data folder.

## Azure storage

The Azure template sets these. By default SODA keeps everything in the data folder.

| Setting | Default | |
|---|---|---|
| `SODA_META_STORE` | `sqlite` | `azure-table` for Azure Table Storage |
| `SODA_BLOB_STORE` | `fs` | `azure-blob` for Azure Blob Storage |
| `SODA_SCAN_LAUNCHER` | `local` | `azure-queue` for Azure Queue Storage |
| `SODA_TABLE_ENDPOINT`, `SODA_BLOB_ENDPOINT`, `SODA_QUEUE_ENDPOINT` | – | Addresses of the storage account |
| `SODA_LAKE_CONTAINER`, `SODA_AUDIT_CONTAINER`, `SODA_SCAN_QUEUE` | `soda-lake`, –, `scan-requests` | Container and queue names |
| `AZURE_CLIENT_ID` | – | Which managed identity to use |
