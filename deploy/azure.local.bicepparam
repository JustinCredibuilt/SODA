using './main.bicep'

// Fill in the <placeholders>. Guide: docs/install/azure.md

param appName = 'soda'
param location = 'canadacentral'

// Pin by digest so the deployed code can't change unnoticed.
param appImage = 'ghcr.io/justincredibuilt/soda-app@sha256:c719ed883889545d84bc8709b8017b0558a36907056e37234ce01cc8aa86a4be'
param collectorImage = 'ghcr.io/justincredibuilt/soda-collector@sha256:e42c57c7bf108d6a55ce4f3a4426892752485012379cdb01414d5ff5b0ab8544'

// Recommended: publish the two GHCR packages as public (they contain no secrets) and leave
// these empty. For private images set them and pass the token at deploy time:
//   az deployment group create ... -p registryPassword=$GHCR_TOKEN
param registryServer = 'ghcr.io'
param registryUsername = 'justincredibuilt'

param portalClientId = 'fca2a409-9c97-4c0c-b4b6-aa6b349260db'
param scannerClientId = 'b0526725-96ea-46ac-9b34-706ed98fc2ad'

// federated = no certificate. keyvault-sign = certificate whose key stays in Key Vault
param scannerAuthMode = 'federated'

// keyvault-sign only: your object ID (az ad signed-in-user show --query id -o tsv)
param keyVaultAdminPrincipalId = ''

// App roles on SODA Portal, assigned to the SODA Readers / SODA Admins groups
param readerRole = 'SODA.Reader'
param adminRole = 'SODA.Admin'

// Office / VPN / Global Secure Access egress ranges. Empty = reachable from anywhere
// (still requires Entra sign-in).
param allowedIngressCidrs = []

// entra = SODA signs people in; easy-auth = Azure does, before requests reach SODA (docs/easy-auth.md)
param authMethod = 'easy-auth'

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

param registryPassword = readEnvironmentVariable('SODA_REGISTRY_PASSWORD')
