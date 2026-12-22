<#
.SYNOPSIS
  Builds SODA's images and deploys them to Azure Container Apps.

.DESCRIPTION
  Runs the steps in docs/install/azure.md. Safe to run again.
  Asks before pushing images, before deploying (after showing what-if) and before
  changing the app registrations. Settings are written to deploy/azure.local.bicepparam;
  main.bicepparam is not changed.

  Before the first run:
    az login --tenant <tenant ID>
    docker login ghcr.io
    SODA Scanner and SODA Portal registered (docs/entra-setup.md)

.EXAMPLE
  .\deploy\deploy-azure.ps1 -SubscriptionId <id> -Registry ghcr.io/<owner> -AllowedCidrs 203.0.113.10/32
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $SubscriptionId,
  # Lower case, for example ghcr.io/contoso
  [Parameter(Mandatory)] [string] $Registry,
  # Public addresses that may reach SODA
  [string[]] $AllowedCidrs = @(),
  # Needed instead of -AllowedCidrs to let any address reach the sign-in page
  [switch] $AllowAnyAddress,
  [string] $ResourceGroup = 'rg-soda',
  [string] $Location = 'canadacentral',
  [string] $Tag = (Get-Date -Format 'yyyyMMdd-HHmmss'),
  [ValidateSet('easy-auth', 'entra')] [string] $AuthMethod = 'easy-auth',
  # Only for private images. The script asks for the token
  [string] $RegistryUsername = '',
  [string] $PortalAppName = 'SODA Portal',
  [string] $ScannerAppName = 'SODA Scanner'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$template = Join-Path $PSScriptRoot 'main.bicep'
$source = Join-Path $PSScriptRoot 'main.bicepparam'
$settings = Join-Path $PSScriptRoot 'azure.local.bicepparam'
$Registry = $Registry.TrimEnd('/').ToLowerInvariant()

function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." } }
function Confirm-Step($question) {
  if ((Read-Host "$question [y/N]") -notmatch '^(y|yes)$') { throw 'Stopped at your request.' }
}
function Write-Text($path, $text) {
  [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $false))
}

function Get-App($name) {
  $json = az ad app list --display-name $name -o json
  Check "Looking up $name"
  $found = @((($json -join "`n") | ConvertFrom-Json) | Where-Object { $_.displayName -eq $name })
  if ($found.Count -ne 1) {
    throw "Expected one app registration named '$name' but found $($found.Count). See docs/entra-setup.md."
  }
  $found[0]
}

function Add-Federation($app, $name, $issuer, $subject) {
  $json = az ad app federated-credential list --id $app.appId -o json
  Check "Reading federated credentials of $($app.displayName)"
  $existing = @((($json -join "`n") | ConvertFrom-Json) | Where-Object { $_.name -eq $name })
  if ($existing.Count -gt 0) {
    if ($existing[0].subject -eq $subject -and $existing[0].issuer -eq $issuer) {
      Write-Host "$name already exists."
      return
    }
    throw "$($app.displayName) already has a credential '$name' for a different identity. Check it in Entra, remove it if it's obsolete, and run this again."
  }
  $file = [IO.Path]::GetTempFileName()
  try {
    Write-Text $file (@{
        name = $name; issuer = $issuer; subject = $subject
        audiences = @('api://AzureADTokenExchange')
      } | ConvertTo-Json)
    az ad app federated-credential create --id $app.appId --parameters "@$file" -o none
    Check "Adding $name"
  }
  finally { Remove-Item $file }
}

function Publish-Image($target, $name) {
  $repo = "$Registry/$name"
  docker push "${repo}:$Tag" | Out-Host
  Check "Pushing $name"
  $json = docker inspect --format '{{json .RepoDigests}}' "${repo}:$Tag"
  Check "Reading the digest of $name"
  $digest = @(($json | ConvertFrom-Json) | Where-Object { $_ -like "$repo@sha256:*" })
  if ($digest.Count -lt 1) { throw "No digest found for $repo." }
  $digest[0]
}

function Set-Param($text, $name, $value) {
  $pattern = "(?m)^param $name = (\[[^\]]*\]|[^\r\n]*)"
  if (-not [regex]::IsMatch($text, $pattern)) { throw "main.bicepparam has no parameter '$name'." }
  $line = "param $name = $value"
  [regex]::Replace($text, $pattern, [Text.RegularExpressions.MatchEvaluator] { param($m) $line }, 'None')
}

# ---------------------------------------------------------------- Checks
Step 'Checking tools, account and app registrations'
if ($AllowedCidrs.Count -eq 0 -and -not $AllowAnyAddress) {
  throw 'Give -AllowedCidrs, or -AllowAnyAddress to let any address reach the sign-in page.'
}
foreach ($cidr in $AllowedCidrs) {
  if ($cidr -notmatch '^\d{1,3}(\.\d{1,3}){3}/\d{1,2}$') { throw "'$cidr' isn't an IPv4 range such as 203.0.113.10/32." }
}
foreach ($tool in 'az', 'docker') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool isn't installed or isn't on PATH." }
}
docker info --format '{{.OSType}}' | Out-Host
Check 'Reaching Docker (is Docker Desktop running?)'

az account set --subscription $SubscriptionId
Check 'Choosing the subscription (run az login first)'
$account = ((az account show -o json) -join "`n") | ConvertFrom-Json
Check 'Reading the account'

$portal = Get-App $PortalAppName
$scanner = Get-App $ScannerAppName

Write-Host "Subscription : $($account.name)"
Write-Host "Tenant       : $($account.tenantId)"
Write-Host "Signed in as : $($account.user.name)"
Write-Host "Target       : $ResourceGroup in $Location"
Write-Host "Images       : $Registry/soda-app:$Tag, $Registry/soda-collector:$Tag"
Write-Host "Sign-in      : $AuthMethod"
Write-Host "Reachable by : $(if ($AllowedCidrs.Count) { $AllowedCidrs -join ', ' } else { 'any address' })"

# ---------------------------------------------------------------- Images
Step 'Building the images'
foreach ($image in @(@('app', 'soda-app'), @('collector', 'soda-collector'))) {
  # Without --provenance=false the push contains an extra manifest that Container Apps can reject.
  docker build --platform linux/amd64 --provenance=false --target $image[0] -t "$Registry/$($image[1]):$Tag" $root
  Check "Building $($image[1])"
}

Confirm-Step "Push both images to ${Registry}?"
$appImage = Publish-Image 'app' 'soda-app'
$collectorImage = Publish-Image 'collector' 'soda-collector'
Write-Host $appImage
Write-Host $collectorImage

if (-not $RegistryUsername) {
  Write-Host "`nAzure must be able to pull both images without signing in. On GHCR a new package is private:"
  Write-Host 'make both packages public in their package settings, or stop and run again with -RegistryUsername.'
  Confirm-Step 'Are both packages public?'
}

# ---------------------------------------------------------------- Settings
$cidrs = if ($AllowedCidrs.Count) { "[`r`n" + (($AllowedCidrs | ForEach-Object { "  '$_'" }) -join "`r`n") + "`r`n]" } else { '[]' }
$text = [IO.File]::ReadAllText($source)
$text = Set-Param $text 'location' "'$Location'"
$text = Set-Param $text 'appImage' "'$appImage'"
$text = Set-Param $text 'collectorImage' "'$collectorImage'"
$text = Set-Param $text 'portalClientId' "'$($portal.appId)'"
$text = Set-Param $text 'scannerClientId' "'$($scanner.appId)'"
$text = Set-Param $text 'allowedIngressCidrs' $cidrs
$text = Set-Param $text 'authMethod' "'$AuthMethod'"
if ($RegistryUsername) {
  $text = Set-Param $text 'registryServer' "'$($Registry.Split('/')[0])'"
  $text = Set-Param $text 'registryUsername' "'$RegistryUsername'"
  # Read from the environment, so the token is never written to a file
  $text += "`r`nparam registryPassword = readEnvironmentVariable('SODA_REGISTRY_PASSWORD')`r`n"
  $secure = Read-Host "Token for $RegistryUsername (read:packages only)" -AsSecureString
  $env:SODA_REGISTRY_PASSWORD = (New-Object Net.NetworkCredential('', $secure)).Password
}
Write-Text $settings $text

# ---------------------------------------------------------------- Deploy
try {
  Step 'Deploying'
  $exists = az group exists -n $ResourceGroup
  Check 'Checking the resource group'
  if ($exists -ne 'true') {
    Confirm-Step "Create resource group $ResourceGroup in ${Location}?"
    az group create -n $ResourceGroup -l $Location -o none
    Check 'Creating the resource group'
  }
  az deployment group what-if -g $ResourceGroup -n main -f $template -p $settings
  Check 'what-if'
  Confirm-Step 'Deploy these changes? This starts costs and the scan schedules.'
  az deployment group create -g $ResourceGroup -n main -f $template -p $settings -o none
  Check 'Deployment'
}
finally { Remove-Item Env:SODA_REGISTRY_PASSWORD -ErrorAction SilentlyContinue }

$out = ((az deployment group show -g $ResourceGroup -n main --query properties.outputs -o json) -join "`n") | ConvertFrom-Json
Check 'Reading the outputs'

# ---------------------------------------------------------------- Entra
Step 'Connecting the app registrations'
$issuer = $out.federatedCredentialIssuer.value
if ($AuthMethod -eq 'easy-auth') { $platform = 'web'; $uris = @($out.easyAuthRedirectUri.value) }
else { $platform = 'spa'; $uris = @($out.portalRedirectUri.value, "$($out.portalRedirectUri.value)blank.html") }

Write-Host "$ScannerAppName will trust the scanner's managed identity: $($out.federatedCredentialSubject.value)"
Write-Host "$PortalAppName will get $platform redirect URIs: $($uris -join ', ')"
if ($AuthMethod -eq 'easy-auth') { Write-Host "$PortalAppName will issue ID tokens and trust the web app's managed identity: $($out.appIdentityPrincipalId.value)" }
Confirm-Step 'Make these changes in Entra?'

Add-Federation $scanner 'soda-scanner' $issuer $out.federatedCredentialSubject.value
if ($AuthMethod -eq 'easy-auth') { Add-Federation $portal 'soda-easy-auth' $issuer $out.appIdentityPrincipalId.value }

# Graph replaces the whole list, so keep the addresses that are already there
$all = @(@($portal.$platform.redirectUris) + $uris | Where-Object { $_ } | Select-Object -Unique)
$change = @{ redirectUris = $all }
if ($AuthMethod -eq 'easy-auth') {
  $change.implicitGrantSettings = @{
    enableIdTokenIssuance     = $true
    enableAccessTokenIssuance = [bool]$portal.web.implicitGrantSettings.enableAccessTokenIssuance
  }
}
$file = [IO.Path]::GetTempFileName()
try {
  Write-Text $file (@{ $platform = $change } | ConvertTo-Json -Depth 5)
  az rest --method PATCH --url "https://graph.microsoft.com/v1.0/applications/$($portal.id)" --headers 'Content-Type=application/json' --body "@$file"
  Check "Updating $PortalAppName"
}
finally { Remove-Item $file }

Step 'Done'
Write-Host "SODA: $($out.appUrl.value)"
Write-Host 'Azure permissions can take a few minutes to apply. Then test the scanner with:'
Write-Host "  az containerapp job start -g $ResourceGroup -n soda-scan-nightly"
Write-Host "  az containerapp job execution list -g $ResourceGroup -n soda-scan-nightly -o table"
