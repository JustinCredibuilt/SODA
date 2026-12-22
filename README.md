# SODA

**SharePoint & OneDrive Assessment.** SODA scans a Microsoft 365 tenant and shows you what's in it: what uses the storage, what's stale, what's shared with whom, and what changed since last time.

![The SODA overview screen](docs/images/overview.png)

- **Storage:** every site, library, folder and file, with the largest, oldest, duplicated and fastest-growing.
- **Access:** what each person or group can reach, who can open a given folder, and which links work for anyone.
- **Governance:** sites with no owner, sites nobody uses, and people who left but still have access.
- **Changes:** what was added, changed, deleted or re-shared between scans.

SODA only reads. It never changes anything in Microsoft 365 and never opens or stores the contents of your files. Your data stays on the computer or in the cloud account you run it on.

Use it in the browser, from the [command line](docs/command-line-and-api.md), over HTTP, or from an AI assistant through MCP.

## Get started

| | |
|---|---|
| **Try it** with invented data, in about five minutes | [Quick start](docs/quick-start.md) |
| **Install it** on Windows, Linux, Docker, Railway or Azure | [Choose where to run SODA](docs/README.md#install) |
| **Use it** | [Using SODA](docs/using-soda.md) |
| **Review it** before you approve it | [Security](docs/security.md) |

All documentation: [docs/](docs/README.md)

## Requirements

- A Microsoft 365 tenant, and someone who can register an app in Entra ID and grant admin consent.
- About 2 GB of memory, and a few GB of disk for scan results.
- Outbound HTTPS to `graph.microsoft.com`, `login.microsoftonline.com` and `<your tenant>.sharepoint.com`.

## Contributing

See [docs/dev/](docs/dev/README.md) to build, test and change SODA.
