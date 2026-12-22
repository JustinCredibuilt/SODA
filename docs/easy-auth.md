# Azure Easy Auth

Easy Auth is the sign-in built into Azure Container Apps. Azure signs people in **before** a request reaches SODA, and SODA then checks the signed token and the person's role itself. Someone without a sign-in never reaches SODA.

```
Browser ──► Azure ──────────► Easy Auth ──► SODA
            address allowed?  signed in?    token valid? role?
```

People sign in once. The web app can still stop when nobody uses it.

Easy Auth works only on Azure Container Apps, and not together with [Tailscale](tailscale.md).

## Set it up

You need SODA Portal, with [roles assigned](entra-setup.md#soda-portal). The commands are for PowerShell, in the SODA folder.

1. In `deploy/main.bicepparam`, set `param authMethod = 'easy-auth'`. Run `what-if` and [deploy](install/azure.md#3-deploy). Nobody can sign in until you've finished these steps.

2. Get the values you need:
   ```powershell
   $out = az deployment group show -g $rg -n main --query properties.outputs -o json | ConvertFrom-Json
   $out.easyAuthRedirectUri.value
   ```

3. In Entra, open **SODA Portal → Authentication → Add a platform → Web**. Paste that address and tick **ID tokens**.

4. Let the web app's managed identity act for SODA Portal, so no client secret is needed:
   ```powershell
   @"
   {
     "name": "soda-easy-auth",
     "issuer": "$($out.federatedCredentialIssuer.value)",
     "subject": "$($out.appIdentityPrincipalId.value)",
     "audiences": ["api://AzureADTokenExchange"]
   }
   "@ | Set-Content fic.json
   az ad app federated-credential create --id <SODA Portal client ID> --parameters fic.json
   Remove-Item fic.json
   ```

5. If users can't consent to apps in your tenant, open **SODA Portal → API permissions**, add the Microsoft Graph **delegated** permissions `openid`, `profile`, `email` and `offline_access`, and grant admin consent.

6. Open SODA in a private browser window. Microsoft's sign-in page should appear before anything from SODA does. New Azure permissions can take a few minutes to apply, so if it fails at first, wait and try again.

## Good to know

- Azure keeps sign-in sessions in the private storage container `soda-signins`. Treat access to it like access to SODA.
- Scripts and AI assistants that call SODA need an Entra token for SODA Portal in the `Authorization` header.
- The app has a secret named `override-use-mi-fic-assertion-client-id`. Azure requires that name. It holds an ID, not a secret, and must stay.

## Turn it off

Set `authMethod = 'entra'` and deploy, add SODA's address to SODA Portal's [redirect URIs](entra-setup.md#redirect-uris), and switch Easy Auth off:

```powershell
az containerapp auth update -g $rg -n soda-app --enabled false
```

Problems? See [Troubleshooting](troubleshooting.md#azure-easy-auth).
