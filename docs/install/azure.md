# Install on Azure Container Apps

The template in `deploy/` creates everything SODA needs in one resource group. No credential is stored: managed identities sign in to storage and to Microsoft 365. The web app stops when nobody uses it, so running costs stay low.

First [register SODA in Entra ID](../entra-setup.md), both SODA Scanner and SODA Portal. Don't add a certificate to SODA Scanner.

## What it creates

The names assume `appName = 'soda'`. `<id>` is a short unique suffix.

| Resource | Purpose |
|---|---|
| Container app `soda-app` | Web app and API |
| Container Apps jobs `soda-scan-*` | Scanner: one job for **New scan**, one for each schedule |
| Storage account `stsoda<id>` | Snapshots, audit log, settings and scan requests. Access keys are disabled |
| Managed identities `id-soda-app`, `id-soda-collector` | Separate identities for the web app and the scanner |
| Log Analytics workspaces | One for app logs, one for security logs |
| Key Vault `kv-soda-<id>` | Only with [Key Vault signing](#key-vault-signing) |

## Before you start

- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) 2.60 or later with Bicep (`az bicep upgrade`), and the SODA repository on your computer.
- **Owner** on the resource group, or **Contributor** plus **Role Based Access Control Administrator**.
- Permission to edit the two app registrations.

The commands are for PowerShell, run in the SODA folder.

## 1. Publish the images

Azure needs two images, `soda-app` and `soda-collector`, in a container registry. Pushing a version tag such as `v1.0.0` to GitHub builds and publishes them, and the workflow's summary lists each one with its digest.

To publish them yourself:

```powershell
$r = "ghcr.io/<owner>"
docker build --target app       -t "$r/soda-app:1.0.0" .
docker build --target collector -t "$r/soda-collector:1.0.0" .
docker push "$r/soda-app:1.0.0"
docker push "$r/soda-collector:1.0.0"
docker inspect --format "{{index .RepoDigests 0}}" "$r/soda-app:1.0.0" "$r/soda-collector:1.0.0"
```

The images contain no secrets, so the simplest choice is to make them public. For a private registry, set `registryServer` and `registryUsername`, and add `-p registryPassword=<token>` when you deploy.

## 2. Fill in the parameters

Edit `deploy/main.bicepparam`:

| Parameter | Value |
|---|---|
| `appImage`, `collectorImage` | The two images, with their digests (`@sha256:…`) |
| `portalClientId`, `scannerClientId` | Client IDs of SODA Portal and SODA Scanner |
| `location` | Azure region |
| `allowedIngressCidrs` | Public addresses that may reach SODA. `[]` allows all; see [Limiting who can reach SODA](../sign-in.md#limiting-who-can-reach-soda) |
| `scanSchedules` | When to scan. Times are in **UTC** |
| `authMethod` | `entra`, or `easy-auth` to have [Azure sign people in first](../easy-auth.md) (recommended) |

Every other parameter is described in `deploy/main.bicep`.

## 3. Deploy

```powershell
$rg = "rg-soda"
az group create -n $rg -l canadacentral
az deployment group what-if -g $rg -f deploy/main.bicep -p deploy/main.bicepparam
az deployment group create  -g $rg -f deploy/main.bicep -p deploy/main.bicepparam
$out = az deployment group show -g $rg -n main --query properties.outputs -o json | ConvertFrom-Json
```

Read what `what-if` prints before you deploy. Later steps use `$out`.

## 4. Let the scanner sign in

This makes SODA Scanner trust the scanner's managed identity, so there's no key to store or renew:

```powershell
@"
{
  "name": "soda-scanner",
  "issuer": "$($out.federatedCredentialIssuer.value)",
  "subject": "$($out.federatedCredentialSubject.value)",
  "audiences": ["api://AzureADTokenExchange"]
}
"@ | Set-Content fic.json
az ad app federated-credential create --id <SODA Scanner client ID> --parameters fic.json
Remove-Item fic.json
```

## 5. Finish sign-in

With `authMethod = 'easy-auth'`, follow [Azure Easy Auth](../easy-auth.md#set-it-up). Otherwise get the address and add it to SODA Portal's [redirect URIs](../entra-setup.md#redirect-uris), with and without `blank.html`:

```powershell
$out.portalRedirectUri.value
```

## 6. Run the first scan

Open SODA and [start a scan](../using-soda.md#scanning), or run a scheduled one now:

```powershell
az containerapp job start -g $rg -n soda-scan-nightly
az containerapp job execution list -g $rg -n soda-scan-nightly -o table
```

## Costs

Approximate monthly costs in US dollars, from US list prices in December 2026. Check the [pricing calculator](https://azure.microsoft.com/pricing/calculator/) for your region.

| | Cost |
|---|---|
| Web app that stops when idle, light use | Usually within the free allowance |
| Scanning | $0–3 |
| Storage | Under $2 |
| Logs | $0–10 |
| Web app kept running (`appMinReplicas = 1`, or Tailscale) | Adds about $23, and up to $78 if Azure doesn't count it as idle |

When the web app has stopped, the first visit takes roughly 10–30 seconds while it starts. Set a budget alert on the resource group so a surprise reaches you early.

## Key Vault signing

If your organization doesn't allow federated credentials, the scanner can sign in with a certificate whose key never leaves Key Vault.

1. Set these parameters and deploy again:
   ```bicep
   param scannerAuthMode = 'keyvault-sign'
   param keyVaultAdminPrincipalId = '<your object ID>'
   ```
   `az ad signed-in-user show --query id -o tsv` prints your object ID.
2. Create the certificate and add its public half to SODA Scanner:
   ```powershell
   $out = az deployment group show -g $rg -n main --query properties.outputs -o json | ConvertFrom-Json
   $kv = $out.keyVaultName.value
   $policy = az keyvault certificate get-default-policy | ConvertFrom-Json
   $policy.keyProperties.exportable = $false
   $policy | ConvertTo-Json -Depth 10 | Set-Content policy.json
   az keyvault certificate create --vault-name $kv -n soda-scanner -p "@policy.json"
   az keyvault certificate download --vault-name $kv -n soda-scanner -f soda-scanner.pem -e PEM
   az ad app credential reset --id <SODA Scanner client ID> --cert "@soda-scanner.pem" --append
   Remove-Item soda-scanner.pem, policy.json
   ```
3. Set `keyVaultAdminPrincipalId` back to `''`, deploy, and remove your **Key Vault Certificates Officer** role from the vault.

Key Vault renews the certificate by itself. Each time, download the new public half and add it to SODA Scanner again.

## Lock the audit log

The audit log is stored so that entries can't be changed or deleted for a year, but that policy can still be removed until you lock it. **Locking can't be undone:** afterwards the period can only be extended, and the storage account can't be deleted while entries are kept.

```powershell
$sa = $out.storageAccountName.value
$etag = az storage container immutability-policy show --account-name $sa -c soda-audit --query etag -o tsv
az storage container immutability-policy lock --account-name $sa -c soda-audit --if-match $etag
```

## Changing and removing

- **Update SODA:** publish new images, put their digests in `main.bicepparam`, run `what-if` and deploy.
- **Change settings:** edit `main.bicepparam` and deploy. Changes made in the Azure portal can be overwritten by the next deployment.
- **Remove a schedule:** delete it from `scanSchedules` and also delete its job: `az containerapp job delete -g $rg -n soda-scan-<name>`.
- **Remove SODA:** delete the resource locks first, then the resource group, then the two app registrations.
