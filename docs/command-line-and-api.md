# Command line, API and AI assistants

Every report in SODA is also available as a command, an HTTP request and a tool for AI assistants. All of them give the same answers.

## Command line

| Installation | How to run a command |
|---|---|
| Windows package | `.\soda.cmd <command>` in the SODA folder |
| Linux service | `sudo -u soda SODA_HOME=/var/lib/soda SODA_ENV_FILE=/etc/soda/soda.env /opt/soda/soda <command>` |
| Docker | `docker compose exec soda /nodejs/bin/node cli.mjs <command>` |
| From source | `pnpm soda <command>` |

On Linux, use [this command](install/linux.md#4-check-the-settings) for `soda doctor --connect`, because only the service can decrypt the scanner's key.

The command line doesn't ask you to sign in. Anyone who can read SODA's data folder can use it.

### Running SODA

| Command | |
|---|---|
| `soda init` | Create the settings file |
| `soda doctor --connect` | Check the settings, sign in to Microsoft 365 and check permissions |
| `soda start` | Run the web app, scanner and schedule. `--open` opens the browser |
| `soda scan` | Scan now, in this window |
| `soda snapshot list` | List the stored scans |
| `soda snapshot use <scan ID>` | Show an older scan. `--discard-newer` also deletes the newer ones |

`soda scan` takes `--depth content,permissions`, `--mode full`, and `--scope sharepoint` or `onedrive`.

### Reports

```
soda overview get
soda sites list --sort storage --limit 20
soda files largest --min-mb 500
soda sharing links --scope anonymous --never-expires
soda people search --q alex
soda access user --principal-key <key from the search>
soda scans changes --scan-id <scan ID> --category file --action deleted
```

- `soda ops` lists every report, and `soda <group> <report> --help` shows its options.
- `--csv` or `--json` changes the output, and `--all` returns every page:
  ```
  soda sharing links --scope anonymous --all --csv > anyone-links.csv
  ```

## AI assistants (MCP)

SODA is an MCP server, so assistants such as Claude can answer questions from your scans. **File names, people's names and permissions in the answers go to the AI service you use.**

On your own computer, add SODA to the assistant's MCP configuration. For the Windows package:

```json
{
  "mcpServers": {
    "soda": {
      "command": "C:\\Users\\<you>\\AppData\\Local\\Programs\\SODA\\soda.cmd",
      "args": ["mcp"]
    }
  }
}
```

It can only read, unless you set `SODA_LOCAL_ROLE=admin`.

A shared installation offers the same tools at `https://<address>/mcp` (Streamable HTTP). Requests need an Entra token and get that person's role.

## HTTP API

| Request | |
|---|---|
| `GET /api/ops` | Every operation you may use, with its parameters |
| `GET /api/<group>/<report>?<parameters>` | Read, for example `/api/sites/list?sort=storage&limit=20` |
| `POST /api/<group>/<action>` | Make a change, with a JSON body |
| `GET /healthz` | Is SODA running? No sign-in needed |
| `GET /readyz` | Is SODA ready to answer? No sign-in needed |

- Send an Entra access token for SODA Portal, scope `api://<client ID>/access_as_user`, as `Authorization: Bearer <token>`.
- Lists return `items` and `nextCursor`. Pass `nextCursor` back as `cursor` for the next page.
- Add `format=csv` to export a whole list.
- Sizes are in bytes.
- Errors look like `{"error": {"code": "…", "message": "…"}}`.
