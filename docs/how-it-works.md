# How SODA works

```
 Microsoft 365 ──► Scanner ──► Snapshot ──► Web app ──► Browser
  (read only)                  (files)      sign-in,     Command line
                                            reports      AI assistants
```

- The **scanner** reads your tenant through Microsoft Graph and SharePoint, using an app you register in Entra ID.
- Each scan produces a **snapshot**: a set of compact files describing sites, files, people and permissions.
- The **web app** answers every question from the current snapshot. Reports are fast and don't touch Microsoft 365, and they show things **as of the last scan**, not live.

On a laptop, server or single container, `soda start` runs the web app and the scanner as two processes. On Azure they're separate containers with separate identities. Only the scanner is given the credential for Microsoft 365.

## What a scan reads

| | What it adds | Time |
|---|---|---|
| **Structure** | Sites, libraries, groups, accounts and storage totals | Minutes |
| **Content** | Every folder and file: name, size, dates and who last changed it | Hours for the first scan of a large tenant |
| **Permissions** | Who has access to what, and every sharing link | The slowest, depending on how many items have their own permissions |

Structure is always included. Microsoft limits how fast any app can read, so SODA slows down when asked to.

**Changes only** scans ask Microsoft what's different since last time, so they're much faster than the first. **Full** scans read everything again. Run one about once a month: it catches anything an incremental scan could have missed.

A new snapshot replaces the current one only when the scan is complete. If a scan fails, reports keep showing the previous one, and you can simply run it again.

## Reading the numbers

- **Storage** is SharePoint's own figure for each site collection.
- **Not in files** is storage SharePoint reports beyond the files SODA can list: older versions, recycle bins and hidden content.
- **Subsites** appear as sites of their own, named `Parent › Subsite`. SharePoint reports storage only for the whole collection, so a subsite shows the size of its files, and totals count each collection once.
- **Access denied** and **locked** sites were found but couldn't be read. Locked sites are often the OneDrives of people who left.

## Change history

Every scan after the first records what changed: sites, libraries, folders, files, permissions, sharing links, group members and accounts.

- Contents of a deleted folder are grouped under it, not listed one by one.
- A site that becomes locked is one change, not thousands of deletions.
- The first time SODA reads a library or a site's permissions, that's the starting point and isn't listed as a change.
- Microsoft 365 doesn't report who deleted, moved or renamed something, so SODA can't either.

SODA keeps the last 6 snapshots by default ([adjustable](using-soda.md#settings)) and the change history of the last 100 scans.

## Limits

- One tenant per installation.
- One scan at a time.
- Except on Azure, one running copy of SODA per data folder.
- The space used by older file versions is included in **Not in files**, not listed per file.
