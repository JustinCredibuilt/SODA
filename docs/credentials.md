# Scanner credential

SODA has one secret that matters: the private key that lets SODA Scanner read Microsoft 365. **Anyone who has it can read every file in the tenant** until you remove it. There's no database password or API key. If you use [Tailscale](tailscale.md) with an auth key, that's a second secret.

Tenant IDs, client IDs and certificate thumbprints aren't secret.

## Where the key is kept

Choose with `SODA_SCANNER_AUTH`. The installation guides use the best one for each host.

| Value | Where the key is | Who could copy it | Used on |
|---|---|---|---|
| `federated` | There isn't one. Azure vouches for the scanner | Nobody | Azure |
| `keyvault-sign` | Azure Key Vault, which signs for SODA | Nobody, if it was created as non-exportable | Azure, or any computer signed in with `az login` |
| `windows-store` | The Windows certificate store. Windows signs for SODA | It can't be exported, but software running as the same account could use it | Windows |
| `certificate` with `SODA_CERT_PATH` | A secret store, which mounts it as a file | Administrators of the machine | Linux, Docker, AWS, Kubernetes |
| `certificate` with `SODA_CERT_PEM` | The host's secret store, which passes it as an environment variable | Anyone who can inspect the running container | Railway and similar |
| `device-code` | No key: you sign in yourself | – | A quick look. SODA sees only what you can open |

`SODA_CERT_PATH` also accepts an ordinary file, but the key is then readable on the disk and in its backups. `soda doctor` warns about it.

## How SODA protects it

- SODA won't start if `soda.env` contains a secret. The message names the setting, never the value.
- With `soda start`, the scanner's credential settings are passed to the scanner and not to the web app.
- Keys and tokens are removed from logs, scan errors and `soda doctor`.
- The container images and downloads contain no secrets.

## Renewing a certificate

Certificates made with the installation guides last one year. Scans stop when one expires, so set a reminder a month ahead.

1. Create a new certificate the same way as the first, and upload its public half to SODA Scanner. The old one keeps working.
2. Switch SODA to the new one: update `SODA_CERT_THUMBPRINT`, or replace the stored secret. Restart SODA.
3. Run `soda doctor --connect`.
4. Delete the old certificate from SODA Scanner, then from the computer or secret store.

With `federated` there's nothing to renew.

## If the key may have leaked

1. In Entra, open **SODA Scanner → Certificates & secrets** and delete that certificate. New sign-ins stop at once. Access already granted can last up to about 90 minutes.
2. Look through **Sign-in logs → Service principal sign-ins** for SODA Scanner, for addresses you don't recognize.
3. Create a new certificate.

Treat a key as leaked if it was ever committed to source control, sent in a message or put in a shared folder, even if you've since deleted it.
