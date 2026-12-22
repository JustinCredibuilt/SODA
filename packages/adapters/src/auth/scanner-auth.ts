import { createHash, randomUUID } from "node:crypto";
import {
  ClientAssertionCredential,
  ClientCertificateCredential,
  DefaultAzureCredential,
  DeviceCodeCredential,
  ManagedIdentityCredential,
  type TokenCredential,
} from "@azure/identity";
import { CertificateClient } from "@azure/keyvault-certificates";
import { CryptographyClient } from "@azure/keyvault-keys";
import type { ScannerAuth, Secret } from "@soda/core";
import { windowsStoreSigner, type CertSigner } from "./windows-cert.ts";

class CredentialAuth implements ScannerAuth {
  constructor(
    readonly mode: "app" | "delegated",
    readonly identity: string,
    private readonly cred: TokenCredential,
  ) {}

  async getToken(resource: string): Promise<string> {
    const t = await this.cred.getToken(`${resource.replace(/\/$/, "")}/.default`);
    if (!t) throw new Error(`No token for ${resource}`);
    return t.token;
  }
}

/**
 * Default in Azure: the scanner's managed identity is a federated credential on the SODA Scanner
 * app registration. MI token (audience api://AzureADTokenExchange) → client assertion → app token.
 */
export function federatedScannerAuth(o: { tenantId: string; scannerClientId: string; managedIdentityClientId?: string }): ScannerAuth {
  const mi = new ManagedIdentityCredential(o.managedIdentityClientId ? { clientId: o.managedIdentityClientId } : {});
  const cred = new ClientAssertionCredential(o.tenantId, o.scannerClientId, async () => {
    const t = await mi.getToken("api://AzureADTokenExchange/.default");
    return t.token;
  });
  return new CredentialAuth("app", `app:${o.scannerClientId} (federated)`, cred);
}

/** Certificate + private key as PEM: in memory (from a secret store), or a file mounted by one. */
export function certificateScannerAuth(o: { tenantId: string; scannerClientId: string; certificatePath?: string; pem?: Secret }): ScannerAuth {
  const cred = o.pem
    ? new ClientCertificateCredential(o.tenantId, o.scannerClientId, { certificate: o.pem.reveal() })
    : new ClientCertificateCredential(o.tenantId, o.scannerClientId, { certificatePath: o.certificatePath! });
  return new CredentialAuth("app", `app:${o.scannerClientId} (certificate)`, cred);
}

/** "Quick look": signs in as a person (device code). Coverage is whatever that person can open. */
export function deviceCodeScannerAuth(o: { tenantId: string; clientId: string; prompt?: (message: string) => void }): ScannerAuth {
  const cred = new DeviceCodeCredential({
    tenantId: o.tenantId,
    clientId: o.clientId,
    userPromptCallback: (info) => (o.prompt ?? ((m) => process.stderr.write(m + "\n")))(info.message),
  });
  return new CredentialAuth("delegated", "delegated (device code)", cred);
}

/**
 * Fallback in Azure: certificate whose private key is NON-EXPORTABLE in Key Vault.
 * The scanner builds the client-assertion JWT and asks Key Vault to sign it (RS256).
 */
export function keyVaultSignScannerAuth(o: { tenantId: string; scannerClientId: string; vaultUri: string; certName: string; managedIdentityClientId?: string }): ScannerAuth {
  const azure: TokenCredential = o.managedIdentityClientId ? new ManagedIdentityCredential({ clientId: o.managedIdentityClientId }) : new DefaultAzureCredential();
  const certs = new CertificateClient(o.vaultUri, azure);
  let cached: { keyId: string; x5t: string } | undefined;
  const load = async () => {
    if (!cached) {
      const cert = await certs.getCertificate(o.certName);
      if (!cert.cer || !cert.keyId) throw new Error(`Certificate ${o.certName} has no public cert or key`);
      cached = { keyId: cert.keyId, x5t: createHash("sha256").update(cert.cer).digest("base64url") };
    }
    return cached;
  };
  const assertion = signedAssertion(o, {
    thumbprint: async () => (await load()).x5t,
    sign: async (digest) => Buffer.from((await new CryptographyClient((await load()).keyId, azure).sign("PS256", digest)).result),
  });
  return new CredentialAuth("app", `app:${o.scannerClientId} (key vault)`, new ClientAssertionCredential(o.tenantId, o.scannerClientId, assertion));
}

/** Windows laptops and servers: the key stays in the Windows certificate store, and Windows signs. */
export function windowsStoreScannerAuth(o: { tenantId: string; scannerClientId: string; thumbprint: string }): ScannerAuth {
  const assertion = signedAssertion(o, windowsStoreSigner({ thumbprint: o.thumbprint }));
  return new CredentialAuth("app", `app:${o.scannerClientId} (Windows certificate)`, new ClientAssertionCredential(o.tenantId, o.scannerClientId, assertion));
}

/** Builds the client-assertion JWT (PS256) with a key held elsewhere: Key Vault or the Windows certificate store. */
export function signedAssertion(o: { tenantId: string; scannerClientId: string }, signer: CertSigner): () => Promise<string> {
  return async () => {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "PS256", typ: "JWT", "x5t#S256": await signer.thumbprint() };
    const payload = { aud: `https://login.microsoftonline.com/${o.tenantId}/oauth2/v2.0/token`, iss: o.scannerClientId, sub: o.scannerClientId, jti: randomUUID(), nbf: now - 60, exp: now + 600 };
    const input = `${b64(header)}.${b64(payload)}`;
    const signature = await signer.sign(createHash("sha256").update(input).digest());
    return `${input}.${signature.toString("base64url")}`;
  };
}

function b64(o: unknown): string {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
