using './main.bicep'

// Fill in the <placeholders>. Guide: docs/install/azure.md

param appName = 'soda'
param location = 'canadacentral'

// Pin by digest so the deployed code can't change unnoticed.
param appImage = 'ghcr.io/<owner>/soda-app@sha256:<digest>'
param collectorImage = 'ghcr.io/<owner>/soda-collector@sha256:<digest>'

// Recommended: publish the two GHCR packages as public (they contain no secrets) and leave
// these empty. For private images set them and pass the token at deploy time:
//   az deployment group create ... -p registryPassword=$GHCR_TOKEN
param registryServer = ''
param registryUsername = ''

param portalClientId = '<SODA Portal app registration client ID>'
param scannerClientId = '<SODA Scanner app registration client ID>'

// federated = no certificate. keyvault-sign = certificate whose key stays in Key Vault
param scannerAuthMode = 'federated'

// keyvault-sign only: your object ID (az ad signed-in-user show --query id -o tsv)
param keyVaultAdminPrincipalId = ''

// App roles on SODA Portal, assigned to the SODA Readers / SODA Admins groups
param readerRole = 'SODA.Reader'
param adminRole = 'SODA.Admin'

// Office / VPN / Global Secure Access egress ranges. Empty = reachable from anywhere
// (still requires Entra sign-in).
param allowedIngressCidrs = [
  '<office egress IP>/32'
  '<VPN egress IP>/32'
]

// entra = SODA signs people in; easy-auth = Azure does, before requests reach SODA (docs/easy-auth.md)
param authMethod = 'entra'

// Tailscale instead of a public address (docs/tailscale.md). None of these is a secret.
param tailscaleHostname = ''
param tailscaleClientId = ''
param tailscaleAudience = ''

// 0 = scale to zero (cold start loads the snapshot); 1 = always warm (roughly $23-78 a month)
param appMinReplicas = 0
param appCpu = '1.0'
param appMemory = '2Gi'

param collectorCpu = '1.0'
param collectorMemory = '2Gi'

// Cron times are in UTC
param scanSchedules = [
  {
    name: 'nightly'
    cron: '0 9 * * *'
    depth: 'structure,content,permissions'
    mode: 'incremental'
  }
  {
    name: 'monthly-full'
    cron: '0 10 1 * *'
    depth: 'structure,content,permissions'
    mode: 'full'
  }
]

param tags = {
  app: 'soda'
  owner: 'it'
}
