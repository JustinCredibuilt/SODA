// =====================================================================================
// SODA — SharePoint & OneDrive Assessment : Azure deployment
// Scope: resource group.   Guide: docs/install/azure.md
//
// What it creates:
//   • soda-app (Container App): SPA + API. Queries Parquet snapshots server-side with
//     embedded DuckDB. Browsers never touch storage.
//   • soda-scan-* (Container Apps Jobs): scanner. Scheduled jobs + one queue-triggered job
//     for "Scan now". Job templates are fixed; the app can only drop a message on a queue.
//   • Storage: Blob (lake / internal / audit-WORM), Tables (MetaStore), Queue (scan requests).
//   • Scanner → Microsoft 365 auth: federated credential on the scanner identity (default,
//     no certificate) or a non-exportable Key Vault key that signs assertions (fallback).
//   • Security logs (Storage writes/deletes, Key Vault audit) go to their own workspace.
//
// Deployer needs Owner, or Contributor + Role Based Access Control Administrator, on the RG.
// =====================================================================================

targetScope = 'resourceGroup'

// ---------- General ----------------------------------------------------------------

@description('Short lower-case name used as a prefix for all resources.')
@minLength(3)
@maxLength(12)
param appName string = 'soda'

@description('Azure region. Canada Central keeps data in Canada.')
param location string = resourceGroup().location

@description('Tags applied to every resource.')
param tags object = {
  app: 'soda'
}

@description('Add CanNotDelete locks to the storage account (and Key Vault if deployed).')
param enableDeleteLocks bool = true

// ---------- Container images -------------------------------------------------------

@description('UI + API image. Pin by digest: ghcr.io/<org>/soda-app@sha256:<digest>')
param appImage string

@description('Scanner image. Pin by digest: ghcr.io/<org>/soda-collector@sha256:<digest>')
param collectorImage string

@description('Registry server for PRIVATE images (e.g. ghcr.io). Leave empty when images are public (recommended: images contain no secrets).')
param registryServer string = ''

@description('Registry user name (private images only).')
param registryUsername string = ''

@description('Registry token (private images only; for GHCR a fine-grained PAT with read:packages).')
@secure()
param registryPassword string = ''

// ---------- Entra ID ---------------------------------------------------------------

@description('Entra tenant that SODA scans and signs users in from.')
param entraTenantId string = tenant().tenantId

@description('Client ID of the "SODA Portal" app registration (user sign-in + API audience).')
param portalClientId string

@description('Client ID of the "SODA Scanner" app registration (app-only Graph / SharePoint access).')
param scannerClientId string

@description('How the scanner authenticates to Microsoft 365. federated = managed identity as a federated credential on SODA Scanner (no certificate). keyvault-sign = non-exportable Key Vault key signs the client assertion.')
@allowed([
  'federated'
  'keyvault-sign'
])
param scannerAuthMode string = 'federated'

@description('keyvault-sign mode only: name of the scanner certificate in Key Vault.')
param scannerCertName string = 'soda-scanner'

@description('keyvault-sign mode only: object ID of the person/group creating the certificate (Certificates Officer). Remove after the cert exists.')
param keyVaultAdminPrincipalId string = ''

@description('Principal type of keyVaultAdminPrincipalId.')
@allowed([
  'User'
  'Group'
])
param keyVaultAdminPrincipalType string = 'User'

@description('App role value (on SODA Portal) for read-only users.')
param readerRole string = 'SODA.Reader'

@description('App role value (on SODA Portal) for administrators.')
param adminRole string = 'SODA.Admin'

@description('How people sign in. entra = SODA does it. easy-auth = Azure does it before a request reaches SODA, and SODA checks the token again. Set up SODA Portal first: docs/easy-auth.md. Ignored with Tailscale.')
@allowed([
  'entra'
  'easy-auth'
])
param authMethod string = 'entra'

// ---------- Network ----------------------------------------------------------------

@description('CIDR ranges allowed to reach the app (office, VPN, Global Secure Access egress). Empty = allow all.')
param allowedIngressCidrs array = []

@description('Tailscale: name for SODA on your tailnet, e.g. soda. Set = no public address at all; only your tailnet can reach it. Empty = public address with Entra sign-in. See docs/tailscale.md.')
param tailscaleHostname string = ''

@description('Tailscale: Client ID of the federated identity (Trust credentials) that trusts the id-soda-app managed identity. Not a secret.')
param tailscaleClientId string = ''

@description('Tailscale: client ID of the Entra app used as the token audience. Not a secret.')
param tailscaleAudience string = ''

@description('Tailscale: tag SODA joins with. Must match the federated identity.')
param tailscaleTag string = 'tag:soda'

// ---------- Sizing & schedules -----------------------------------------------------

@description('Minimum app replicas. 0 = scale to zero (first request after idle waits for start-up + snapshot load). 1 = always warm.')
@minValue(0)
param appMinReplicas int = 0

@description('Maximum app replicas.')
@minValue(1)
param appMaxReplicas int = 2

@description('App vCPU. Embedded DuckDB + local snapshot cache: 1.0 gives 2 GiB RAM and 4 GiB ephemeral disk.')
@allowed([
  '1.0'
  '1.5'
  '2.0'
])
param appCpu string = '1.0'

@description('App memory; must be 2x appCpu.')
@allowed([
  '2Gi'
  '3Gi'
  '4Gi'
])
param appMemory string = '2Gi'

@description('Scanner vCPU (memory must be 2x). 1.0 gives 4 GiB ephemeral disk; above 1.0 gives 8 GiB.')
@allowed([
  '0.5'
  '1.0'
  '1.5'
  '2.0'
])
param collectorCpu string = '1.0'

@description('Scanner memory; must be 2x collectorCpu.')
@allowed([
  '1Gi'
  '2Gi'
  '3Gi'
  '4Gi'
])
param collectorMemory string = '2Gi'

@description('Maximum run time of one scanner execution, in seconds.')
param collectorTimeoutSeconds int = 43200

@description('Scheduled scans. cron is UTC. depth = comma list of structure,content,permissions,versions. mode = incremental|full.')
param scanSchedules array = [
  {
    // Incremental permissions: only items Graph flags as re-shared (plus site and library permissions) are re-read.
    name: 'nightly'
    cron: '0 9 * * *' // 09:00 UTC ≈ 02:00 Mountain
    depth: 'structure,content,permissions'
    mode: 'incremental'
  }
  {
    // Safety net: re-lists every item and re-checks every item's permissions (slow: hours on a large tenant).
    name: 'monthly-full'
    cron: '0 10 1 * *' // 1st of the month, 10:00 UTC ≈ 03:00 Mountain
    depth: 'structure,content,permissions'
    mode: 'full'
  }
]

// ---------- Data & logs ------------------------------------------------------------

@description('Days before abandoned staging uploads (soda-internal/tmp/) are deleted.')
param stagingCleanupDays int = 7

@description('Blob soft-delete retention in days.')
param blobSoftDeleteDays int = 14

@description('Days audit blobs are write-once (immutability policy, created UNLOCKED; lock manually once settled).')
param auditImmutabilityDays int = 365

@description('Container/app log workspace: daily ingestion cap in GB (cost guard).')
param logDailyCapGb int = 1

@description('Container/app log retention in days.')
param logRetentionDays int = 30

@description('Security log workspace retention in days (no ingestion cap).')
param securityLogRetentionDays int = 90

@description('Key Vault purge protection (keyvault-sign mode). Cannot be turned off once on.')
param keyVaultPurgeProtection bool = true

// =====================================================================================
// Names & constants
// =====================================================================================

var suffix = take(uniqueString(resourceGroup().id), 8)
var names = {
  logs: 'log-${appName}-${suffix}'
  securityLogs: 'log-${appName}-sec-${suffix}'
  env: 'cae-${appName}-${suffix}'
  app: '${appName}-app'
  jobPrefix: '${appName}-scan-'
  storage: toLower('st${appName}${suffix}')
  keyVault: 'kv-${appName}-${suffix}'
  appIdentity: 'id-${appName}-app'
  collectorIdentity: 'id-${appName}-collector'
}

var useKeyVault = scannerAuthMode == 'keyvault-sign'
var useTailscale = !empty(tailscaleHostname)
var useEasyAuth = authMethod == 'easy-auth' && !useTailscale // Easy Auth only covers Azure's own address

var containers = {
  lake: 'soda-lake' // published snapshots + trends; app reads
  internal: 'soda-internal' // staging, backups; scanner only
  audit: 'soda-audit' // write-once audit archive; append only
  signIns: 'soda-signins' // Easy Auth sessions; only with authMethod = 'easy-auth'
}

var scanQueueName = 'scan-requests'

// MetaStore tables and who may write (w) or read (r) each. '' = no access.
var tablePerms = [
  { name: 'scans', app: 'w', collector: 'w' }
  { name: 'scantasks', app: '', collector: 'w' }
  { name: 'drives', app: '', collector: 'w' }
  { name: 'state', app: 'r', collector: 'w' } // current_scan_id and other scanner-owned state
  { name: 'settings', app: 'w', collector: 'r' }
  { name: 'views', app: 'w', collector: '' }
  { name: 'audit', app: 'w', collector: 'w' }
  { name: 'locks', app: '', collector: 'w' }
]

// Built-in role definition IDs
var roles = {
  blobDataReader: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
  blobDataContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  tableDataReader: '76199698-9eea-4c19-bc75-cec21354c6b6'
  tableDataContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
  queueMessageSender: 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'
  queueMessageProcessor: '8a0f0c08-91a1-4084-bc3d-661d67233fed'
  queueDataReader: '19e7f393-937e-4f77-808e-94535e297925'
  kvCryptoUser: '12338af0-0e69-4776-bea7-57ae8d297424'
  kvCertificatesOfficer: 'a4417e6f-fecd-4de8-b567-7b0420556985'
}

var useRegistry = !empty(registryServer)
var registries = useRegistry
  ? [
      {
        server: registryServer
        username: registryUsername
        passwordSecretRef: 'registry-password'
      }
    ]
  : []
var registrySecrets = useRegistry
  ? [
      {
        name: 'registry-password'
        value: registryPassword
      }
    ]
  : []

var ipRestrictions = [
  for (cidr, i) in allowedIngressCidrs: {
    name: 'allow-${i}'
    ipAddressRange: cidr
    action: 'Allow'
  }
]

// =====================================================================================
// Monitoring
// =====================================================================================

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: names.logs
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logRetentionDays
    workspaceCapping: {
      dailyQuotaGb: logDailyCapGb
    }
  }
}

// Separate, uncapped workspace so a noisy app can never crowd out security logs.
// Only writes/deletes and Key Vault audit events land here, so volume stays small.
resource securityLogs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: names.securityLogs
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: securityLogRetentionDays
  }
}

// =====================================================================================
// Container Apps environment
// =====================================================================================

resource env 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: names.env
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}

// =====================================================================================
// Identities
// =====================================================================================

resource appIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: names.appIdentity
  location: location
  tags: tags
}

resource collectorIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: names.collectorIdentity
  location: location
  tags: tags
}

// =====================================================================================
// Storage
// =====================================================================================

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: names.storage
  location: location
  tags: tags
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false // Entra ID only — also disables account SAS / service SAS
    allowCrossTenantReplication: false
    defaultToOAuthAuthentication: true
    publicNetworkAccess: 'Enabled' // protected by identity: access keys are off
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: {
      enabled: true
      days: blobSoftDeleteDays
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: blobSoftDeleteDays
    }
    // No CORS rules: browsers never read storage directly.
  }
}

resource lakeContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: containers.lake
  properties: {
    publicAccess: 'None'
  }
}

resource internalContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: containers.internal
  properties: {
    publicAccess: 'None'
  }
}

resource signInsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (useEasyAuth) {
  parent: blobService
  name: containers.signIns
  properties: {
    publicAccess: 'None'
  }
}

resource auditContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: containers.audit
  properties: {
    publicAccess: 'None'
  }
}

// Write-once audit archive. Created UNLOCKED so it can still be adjusted; lock it once
// settled (locking is irreversible). Append blobs can keep growing while protected.
resource auditImmutability 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies@2023-05-01' = {
  parent: auditContainer
  name: 'default'
  properties: {
    immutabilityPeriodSinceCreationInDays: auditImmutabilityDays
    allowProtectedAppendWrites: true
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource tables 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = [
  for t in tablePerms: {
    parent: tableService
    name: t.name
  }
]

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource scanQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: scanQueueName
}

// Only clears abandoned staging and old blob versions; snapshot retention (keep last N)
// is done by the scanner, so these rules can never delete a live snapshot.
resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'clean-staging'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [
                'blockBlob'
              ]
              prefixMatch: [
                '${containers.internal}/tmp/'
              ]
            }
            actions: {
              baseBlob: {
                delete: {
                  daysAfterModificationGreaterThan: stagingCleanupDays
                }
              }
              version: {
                delete: {
                  daysAfterCreationGreaterThan: stagingCleanupDays
                }
              }
            }
          }
        }
        {
          name: 'expire-old-versions'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [
                'blockBlob'
              ]
              prefixMatch: [
                '${containers.lake}/'
                '${containers.internal}/'
              ]
            }
            actions: {
              version: {
                delete: {
                  daysAfterCreationGreaterThan: 30
                }
              }
            }
          }
        }
      ]
    }
  }
  dependsOn: [
    lakeContainer
    internalContainer
  ]
}

resource storageLock 'Microsoft.Authorization/locks@2020-05-01' = if (enableDeleteLocks) {
  name: 'soda-storage-nodelete'
  scope: storage
  properties: {
    level: 'CanNotDelete'
    notes: 'SODA data and audit archive. Remove deliberately before deleting.'
  }
}

// --- Security diagnostics: writes and deletes only (reads would be very noisy) ---

var storageSecurityLogs = [
  {
    category: 'StorageWrite'
    enabled: true
  }
  {
    category: 'StorageDelete'
    enabled: true
  }
]

resource blobDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'security'
  scope: blobService
  properties: {
    workspaceId: securityLogs.id
    logs: storageSecurityLogs
  }
}

resource tableDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'security'
  scope: tableService
  properties: {
    workspaceId: securityLogs.id
    logs: storageSecurityLogs
  }
}

resource queueDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'security'
  scope: queueService
  properties: {
    workspaceId: securityLogs.id
    logs: storageSecurityLogs
  }
}

// =====================================================================================
// Key Vault — only for scannerAuthMode = keyvault-sign
// =====================================================================================

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = if (useKeyVault) {
  name: names.keyVault
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: keyVaultPurgeProtection ? true : null
    publicNetworkAccess: 'Enabled'
  }
}

resource keyVaultDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (useKeyVault) {
  name: 'security'
  scope: keyVault
  properties: {
    workspaceId: securityLogs.id
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
  }
}

resource keyVaultLock 'Microsoft.Authorization/locks@2020-05-01' = if (useKeyVault && enableDeleteLocks) {
  name: 'soda-keyvault-nodelete'
  scope: keyVault
  properties: {
    level: 'CanNotDelete'
    notes: 'Holds the SODA scanner signing key.'
  }
}

// Scanner may SIGN with the key but never export it.
resource collectorCrypto 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (useKeyVault) {
  name: guid(resourceGroup().id, names.keyVault, collectorIdentity.id, roles.kvCryptoUser)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.kvCryptoUser)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource kvAdmin 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (useKeyVault && !empty(keyVaultAdminPrincipalId)) {
  name: guid(resourceGroup().id, names.keyVault, keyVaultAdminPrincipalId, roles.kvCertificatesOfficer)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.kvCertificatesOfficer)
    principalId: keyVaultAdminPrincipalId
    principalType: keyVaultAdminPrincipalType
  }
}

// =====================================================================================
// Role assignments — storage (least privilege, container/table/queue scoped)
// =====================================================================================

// App: read published snapshots only (not staging/backups)
resource appLakeRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(lakeContainer.id, appIdentity.id, roles.blobDataReader)
  scope: lakeContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataReader)
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// App + scanner: append to the write-once audit archive (immutability blocks edits/deletes)
resource appAuditWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(auditContainer.id, appIdentity.id, roles.blobDataContributor)
  scope: auditContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Easy Auth runs beside the app with the app's identity and keeps its sessions here
resource appSignIns 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (useEasyAuth) {
  name: guid(storage.id, containers.signIns, appIdentity.id, roles.blobDataContributor)
  scope: signInsContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource collectorAuditWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(auditContainer.id, collectorIdentity.id, roles.blobDataContributor)
  scope: auditContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Scanner: write snapshots and internal staging/backups
resource collectorLakeWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(lakeContainer.id, collectorIdentity.id, roles.blobDataContributor)
  scope: lakeContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource collectorInternalWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(internalContainer.id, collectorIdentity.id, roles.blobDataContributor)
  scope: internalContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Tables — per table, per identity
resource appTableRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (t, i) in tablePerms: if (t.app != '') {
    name: guid(storage.id, 'table', t.name, appIdentity.id)
    scope: tables[i]
    properties: {
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        t.app == 'w' ? roles.tableDataContributor : roles.tableDataReader
      )
      principalId: appIdentity.properties.principalId
      principalType: 'ServicePrincipal'
    }
  }
]

resource collectorTableRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (t, i) in tablePerms: if (t.collector != '') {
    name: guid(storage.id, 'table', t.name, collectorIdentity.id)
    scope: tables[i]
    properties: {
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        t.collector == 'w' ? roles.tableDataContributor : roles.tableDataReader
      )
      principalId: collectorIdentity.properties.principalId
      principalType: 'ServicePrincipal'
    }
  }
]

// Queue — app may only SEND scan requests; scanner may read/process them
resource appQueueSend 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(scanQueue.id, appIdentity.id, roles.queueMessageSender)
  scope: scanQueue
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueMessageSender)
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource collectorQueueProcess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(scanQueue.id, collectorIdentity.id, roles.queueMessageProcessor)
  scope: scanQueue
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueMessageProcessor)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// The scale rule's queue-length check reads queue properties
resource collectorQueueRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(scanQueue.id, collectorIdentity.id, roles.queueDataReader)
  scope: scanQueue
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueDataReader)
    principalId: collectorIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// =====================================================================================
// Settings passed to containers (read by the adapters)
// =====================================================================================

var commonEnv = [
  { name: 'SODA_META_STORE', value: 'azure-table' } // azure-table | sqlite | postgres
  { name: 'SODA_TABLE_ENDPOINT', value: storage.properties.primaryEndpoints.table }
  { name: 'SODA_BLOB_STORE', value: 'azure-blob' } // azure-blob | s3 | fs
  { name: 'SODA_BLOB_ENDPOINT', value: storage.properties.primaryEndpoints.blob }
  { name: 'SODA_LAKE_CONTAINER', value: containers.lake }
  { name: 'SODA_AUDIT_CONTAINER', value: containers.audit }
  { name: 'SODA_SCAN_LAUNCHER', value: 'azure-queue' } // azure-queue | local
  { name: 'SODA_QUEUE_ENDPOINT', value: storage.properties.primaryEndpoints.queue }
  { name: 'SODA_SCAN_QUEUE', value: scanQueueName }
  { name: 'ENTRA_TENANT_ID', value: entraTenantId }
]


// No key: the app's managed identity signs in to Tailscale. The container has no disk of its own,
// so it joins as a temporary machine and leaves when it stops.
var tailscaleEnv = useTailscale
  ? [
      { name: 'SODA_TAILSCALE_HOSTNAME', value: tailscaleHostname }
      { name: 'SODA_TAILSCALE_STATE', value: 'mem:' }
      { name: 'SODA_TAILSCALE_TAG', value: tailscaleTag }
      { name: 'TS_CLIENT_ID', value: '${tailscaleClientId}?ephemeral=true&preauthorized=true' }
      { name: 'TS_AUDIENCE', value: tailscaleAudience }
    ]
  : []

var appEnv = concat(commonEnv, tailscaleEnv, [
  { name: 'PORT', value: '8080' }
  { name: 'AZURE_CLIENT_ID', value: appIdentity.properties.clientId } // selects the user-assigned identity
  { name: 'ENTRA_PORTAL_CLIENT_ID', value: portalClientId }
  { name: 'SODA_AUTH_METHOD', value: useEasyAuth ? 'easy-auth' : 'entra' }
  { name: 'SODA_READER_ROLE', value: readerRole }
  { name: 'SODA_ADMIN_ROLE', value: adminRole }
  { name: 'SODA_QUERY_STORE', value: 'duckdb' } // duckdb | postgres (future)
  { name: 'SODA_SNAPSHOT_CACHE_DIR', value: '/tmp/soda-cache' }
])

var collectorEnv = concat(commonEnv, [
  { name: 'AZURE_CLIENT_ID', value: collectorIdentity.properties.clientId }
  { name: 'SODA_INTERNAL_CONTAINER', value: containers.internal }
  { name: 'GRAPH_CLIENT_ID', value: scannerClientId }
  { name: 'SODA_SCANNER_AUTH', value: scannerAuthMode } // federated | keyvault-sign | file (local)
  { name: 'SODA_KEYVAULT_URI', value: useKeyVault ? keyVault!.properties.vaultUri : '' }
  { name: 'SODA_SCANNER_CERT_NAME', value: useKeyVault ? scannerCertName : '' }
  { name: 'SODA_TEMP_DIR', value: '/tmp/soda' }
])

// =====================================================================================
// Container App: UI + API (server-side DuckDB)
// =====================================================================================

resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: names.app
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${appIdentity.id}': {}
    }
  }
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: useTailscale
        ? null
        : {
            external: true
            targetPort: 8080
            transport: 'auto'
            allowInsecure: false
            ipSecurityRestrictions: ipRestrictions
            traffic: [
              {
                latestRevision: true
                weight: 100
              }
            ]
          }
      registries: registries
      // Not a secret: Azure's fixed name for "use this managed identity instead of a client secret"
      secrets: concat(registrySecrets, useEasyAuth
        ? [
            {
              name: 'override-use-mi-fic-assertion-client-id'
              value: appIdentity.properties.clientId
            }
          ]
        : [])
    }
    template: {
      containers: [
        {
          name: 'soda-app'
          image: appImage
          resources: {
            cpu: json(appCpu)
            memory: appMemory
          }
          env: appEnv
          probes: [
            {
              type: 'Startup' // allows time to load the current snapshot after scale-from-zero
              httpGet: {
                path: '/healthz'
                port: 8080
              }
              periodSeconds: 5
              failureThreshold: 24
            }
            {
              type: 'Liveness'
              httpGet: {
                path: '/healthz'
                port: 8080
              }
              periodSeconds: 30
            }
            {
              type: 'Readiness'
              httpGet: {
                path: '/readyz'
                port: 8080
              }
              periodSeconds: 10
            }
          ]
        }
      ]
      scale: {
        // Behind Tailscale nothing outside can wake the app, and one name means one copy.
        minReplicas: useTailscale ? 1 : appMinReplicas
        maxReplicas: useTailscale ? 1 : appMaxReplicas
        rules: useTailscale
          ? []
          : [
              {
                name: 'http'
                http: {
                  metadata: {
                    concurrentRequests: '30'
                  }
                }
              }
            ]
      }
    }
  }
  dependsOn: [
    appLakeRead
    appAuditWrite
    appTableRoles
    appQueueSend
  ]
}

// Azure's built-in sign-in ("Easy Auth"), in front of the app
resource appSignIn 'Microsoft.App/containerApps/authConfigs@2026-07-01' = if (useEasyAuth) {
  parent: app
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: portalClientId
          clientSecretSettingName: 'override-use-mi-fic-assertion-client-id'
          openIdIssuer: '${environment().authentication.loginEndpoint}${entraTenantId}/v2.0'
        }
        validation: {
          allowedAudiences: [
            portalClientId
            'api://${portalClientId}'
          ]
        }
        login: {
          loginParameters: [
            'scope=openid profile email offline_access' // offline_access: renew without asking again
          ]
        }
      }
    }
    login: {
      // Needed so Azure passes SODA the signed token it verifies
      tokenStore: {
        enabled: true
        azureBlobStorage: {
          blobContainerUri: '${storage.properties.primaryEndpoints.blob}${containers.signIns}'
          managedIdentityResourceId: appIdentity.id
        }
      }
    }
  }
  dependsOn: [
    appSignIns
  ]
}

// =====================================================================================
// Container Apps Jobs: scanner (separate image + identity; fixed templates)
// =====================================================================================

var collectorContainer = {
  name: 'soda-collector'
  image: collectorImage
  resources: {
    cpu: json(collectorCpu)
    memory: collectorMemory
  }
}

// "Scan now": the app enqueues {depth, mode, scope, requestedBy}. The job starts when the
// queue has a message; the scanner validates the message against an allow-list before acting.
resource onDemandJob 'Microsoft.App/jobs@2025-01-01' = {
  name: '${names.jobPrefix}ondemand'
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${collectorIdentity.id}': {}
    }
  }
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Event'
      replicaTimeout: collectorTimeoutSeconds
      replicaRetryLimit: 1
      eventTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
        scale: {
          minExecutions: 0
          maxExecutions: 1
          pollingInterval: 30
          rules: [
            {
              name: 'scan-requests'
              type: 'azure-queue'
              metadata: {
                accountName: storage.name
                queueName: scanQueueName
                queueLength: '1'
              }
              identity: collectorIdentity.id
            }
          ]
        }
      }
      registries: registries
      secrets: registrySecrets
    }
    template: {
      containers: [
        union(collectorContainer, {
          env: concat(collectorEnv, [
            { name: 'SODA_SCAN_TRIGGER', value: 'queue' }
          ])
        })
      ]
    }
  }
  dependsOn: [
    collectorLakeWrite
    collectorInternalWrite
    collectorAuditWrite
    collectorTableRoles
    collectorQueueProcess
    collectorQueueRead
  ]
}

resource scheduledJobs 'Microsoft.App/jobs@2025-01-01' = [
  for s in scanSchedules: {
    name: '${names.jobPrefix}${s.name}'
    location: location
    tags: tags
    identity: {
      type: 'UserAssigned'
      userAssignedIdentities: {
        '${collectorIdentity.id}': {}
      }
    }
    properties: {
      environmentId: env.id
      workloadProfileName: 'Consumption'
      configuration: {
        triggerType: 'Schedule'
        replicaTimeout: collectorTimeoutSeconds
        replicaRetryLimit: 1
        scheduleTriggerConfig: {
          cronExpression: s.cron
          parallelism: 1
          replicaCompletionCount: 1
        }
        registries: registries
        secrets: registrySecrets
      }
      template: {
        containers: [
          union(collectorContainer, {
            env: concat(collectorEnv, [
              { name: 'SODA_SCAN_TRIGGER', value: s.name }
              { name: 'SODA_SCAN_DEPTH', value: s.depth }
              { name: 'SODA_SCAN_MODE', value: s.mode }
            ])
          })
        ]
      }
    }
    dependsOn: [
      collectorLakeWrite
      collectorInternalWrite
      collectorAuditWrite
      collectorTableRoles
    ]
  }
]

// =====================================================================================
// Outputs
// =====================================================================================

output appUrl string = useTailscale ? 'https://${tailscaleHostname}.<your-tailnet>.ts.net' : 'https://${app.properties.configuration.ingress.fqdn}'
@description('SPA redirect URIs for SODA Portal: this address and the same address + blank.html.')
output portalRedirectUri string = useTailscale ? 'https://${tailscaleHostname}.<your-tailnet>.ts.net/' : 'https://${app.properties.configuration.ingress.fqdn}/'
@description('Easy Auth: Web redirect URI for SODA Portal.')
output easyAuthRedirectUri string = useTailscale ? '' : 'https://${app.properties.configuration.ingress.fqdn}/.auth/login/aad/callback'
output storageAccountName string = storage.name
output keyVaultName string = useKeyVault ? keyVault!.name : ''
output onDemandJobName string = onDemandJob.name
output scheduledJobNames array = [for (s, i) in scanSchedules: scheduledJobs[i].name]
output collectorIdentityPrincipalId string = collectorIdentity.properties.principalId
output collectorIdentityClientId string = collectorIdentity.properties.clientId
output appIdentityPrincipalId string = appIdentity.properties.principalId
output federatedCredentialIssuer string = '${environment().authentication.loginEndpoint}${entraTenantId}/v2.0'
output federatedCredentialSubject string = collectorIdentity.properties.principalId
