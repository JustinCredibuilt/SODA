# Register SODA in Entra ID

You create up to two app registrations, once:

| App | What it's for | Needed when |
|---|---|---|
| **SODA Scanner** | Reads SharePoint and OneDrive | Always |
| **SODA Portal** | Signs people in to SODA | Anyone else will use SODA, or it runs on a server or in the cloud |

You need permission to register apps and grant admin consent, for example **Global Administrator**. All steps are in the [Entra admin center](https://entra.microsoft.com).

## SODA Scanner

1. **App registrations → New registration.** Name it `SODA Scanner`, choose **Accounts in this organizational directory only**, and leave the redirect URI empty.
2. **API permissions → Add a permission → Microsoft Graph → Application permissions.** Add:

   | Permission | Lets SODA read |
   |---|---|
   | `Sites.Read.All` | Sites and libraries |
   | `Files.Read.All` | File and folder details |
   | `User.Read.All` | Names and account status |
   | `GroupMember.Read.All` | Group membership |
   | `AuditLog.Read.All` | Last sign-in dates. Optional, and needs Entra ID P1 |

3. For permission scans, also **Add a permission → SharePoint → Application permissions → `Sites.FullControl.All`**. SharePoint doesn't let an app read who has access with anything less. SODA itself refuses to send anything but read requests; see [Security](security.md#microsoft-365-permissions).
4. **Grant admin consent.**
5. On **Overview**, note the **Application (client) ID** and **Directory (tenant) ID**.

Don't create a client secret: SharePoint doesn't accept them for this. Your installation guide explains which credential to add.

## SODA Portal

1. **New registration.** Name it `SODA Portal`, single tenant, no redirect URI yet.
2. **Expose an API.** Next to Application ID URI choose **Add** and accept the default, `api://<client ID>`. Then **Add a scope** named `access_as_user`, which admins and users can consent to.
3. **App roles → Create app role**, twice. Allowed member types: **Users/Groups**.

   | Display name | Value |
   |---|---|
   | SODA Reader | `SODA.Reader` |
   | SODA Admin | `SODA.Admin` |

4. **Enterprise applications → SODA Portal → Properties:** set **Assignment required** to **Yes**.
5. **Users and groups:** give people a role. Assigning a group needs Entra ID P1. See [what each role can do](sign-in.md#roles).
6. On **Overview**, note the **Application (client) ID**.

### Redirect URIs

Add these once you know SODA's address: **Authentication → Add a platform → Single-page application**. Each address needs two entries:

```
https://soda.example.com/
https://soda.example.com/blank.html
```

To use Entra sign-in on your own computer, add `http://localhost:8080/` and `http://localhost:8080/blank.html`. Every other address must start with `https://`.

If you use [Azure Easy Auth](easy-auth.md), its guide has you add a different one.

## What you should have now

| Value | Setting |
|---|---|
| Directory (tenant) ID | `ENTRA_TENANT_ID` |
| SODA Scanner's client ID | `GRAPH_CLIENT_ID` |
| SODA Portal's client ID | `ENTRA_PORTAL_CLIENT_ID` |
| Your SharePoint name: `contoso` in `contoso.sharepoint.com` | `SODA_TENANT_NAME` |

None of these is secret.
