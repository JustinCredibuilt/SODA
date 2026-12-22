# Install on Railway

[Railway](https://railway.com) runs SODA from its repository without a server to manage. First [register SODA in Entra ID](../entra-setup.md), both SODA Scanner and SODA Portal.

> SODA gets a public address here, protected by Entra sign-in. If a list of every file in your organization shouldn't be reachable from the internet at all, add [Tailscale](../tailscale.md).

## 1. Create the scanner's certificate

On a trusted Linux or macOS computer:

```bash
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=SODA Scanner (Railway)" -keyout soda.key -out soda.crt
cat soda.crt soda.key | base64 | tr -d '\n'
```

Keep the last command's output for step 3. In Entra, upload `soda.crt` under **SODA Scanner → Certificates & secrets → Certificates**.

## 2. Create the project

1. Choose **New project → Deploy from GitHub repo** and pick your copy of the SODA repository.
2. Add a **volume** to the service, mounted at `/data`.
3. Leave **Serverless** off, or scheduled scans won't run.

The first deployment stops with a message about missing settings. That's expected.

## 3. Add the variables

| Variable | Value |
|---|---|
| `ENTRA_TENANT_ID` | Tenant ID |
| `ENTRA_PORTAL_CLIENT_ID` | SODA Portal's client ID |
| `GRAPH_CLIENT_ID` | SODA Scanner's client ID |
| `SODA_TENANT_NAME` | `contoso`, as in `contoso.sharepoint.com` |
| `SODA_SCANNER_AUTH` | `certificate` |
| `SODA_CERT_PEM` | The output from step 1 |
| `RAILWAY_RUN_UID` | `0`. Railway's volumes belong to root, so the container has to run as root to use them |

Open the menu next to `SODA_CERT_PEM` and choose **Seal**, so nobody can read it back. Then delete `soda.key` and clear the output from your terminal.

To scan automatically, add a [schedule](../configuration.md#scheduled-scans) and `SODA_SCAN_TIMEZONE`.

## 4. Give it an address

1. **Settings → Networking → Generate domain.**
2. Add that address to SODA Portal's [redirect URIs](../entra-setup.md#redirect-uris).
3. Deploy. The log should say `listening`.

Open the address and [run the first scan](../using-soda.md#scanning).
