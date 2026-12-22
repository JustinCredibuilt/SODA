import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jwtVerify } from "jose";
import { signedAssertion, windowsStoreSigner } from "@soda/adapters";
import { createApp, startServer } from "@soda/api";
import { Secret, redact, silentLogger } from "@soda/core";
import { createRuntime, loadConfig, takeSecret } from "@soda/runtime";
import { SyntheticTenantSource, runWorker } from "@soda/scanner";

let saved: NodeJS.ProcessEnv;
let home: string;
beforeEach(() => {
  saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(SODA_|ENTRA_|GRAPH_|AZURE_)/.test(k)) delete process.env[k];
  home = mkdtempSync(join(tmpdir(), "soda-dep-"));
  process.env.SODA_HOME = home;
});
afterEach(() => {
  process.env = saved;
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pem = `-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n${keyPem}`;

describe("secrets", () => {
  it("never prints a secret, however it's logged", () => {
    const s = new Secret("correct-horse-battery");
    expect([String(s), JSON.stringify({ s }), inspect({ s }), `${s}`].join()).not.toContain("horse");
    expect(redact("failed with correct-horse-battery")).toBe("failed with [secret]");
    expect(redact(JSON.stringify({ m: pem }))).not.toContain(keyPem.split("\n")[2]);
    expect(redact("Authorization: Bearer abcdefghijklmnop")).not.toContain("abcdefgh");
    expect(redact("AccountName=a;AccountKey=abc123==;x")).toBe("AccountName=a;AccountKey=[secret];x");
    expect(redact("GET https://x.blob.core.windows.net/a?sv=1&sig=abc%2B")).toMatch(/sig=\[secret\]$/);
  });

  it.each([
    ["plain", pem],
    ["escaped line breaks", pem.replaceAll("\n", "\\n")],
    ["base64", Buffer.from(pem).toString("base64")],
  ])("takes the certificate from the environment once (%s)", (_n, value) => {
    process.env.SODA_CERT_PEM = value;
    const c = loadConfig();
    expect(process.env.SODA_CERT_PEM).toBeUndefined();
    expect(c.certificatePem?.reveal().trim()).toBe(pem.trim());
    expect(JSON.stringify(c)).not.toContain("BEGIN PRIVATE KEY");
    expect(takeSecret("SODA_CERT_PEM")?.reveal().trim()).toBe(pem.trim());
  });

  it("reads settings from soda.env, but refuses to start if it holds a secret", () => {
    const file = join(home, "soda.env");
    writeFileSync(file, "PORT=9123\nSODA_TENANT_NAME=contoso\nSODA_DUCKDB_MEMORY=\n");
    process.env.SODA_TENANT_NAME = "from-environment";
    expect(loadConfig()).toMatchObject({ port: 9123, tenantName: "from-environment", duckdbMemory: "1200MB" });
    for (const line of [`SODA_CERT_PEM=${Buffer.from(pem).toString("base64")}`, "MY_PASSWORD=hunter2hunter2", "SODA_X=DefaultEndpointsProtocol=https;AccountKey=abc"]) {
      writeFileSync(file, line);
      expect(() => loadConfig()).toThrow(/contains a secret/);
      try {
        loadConfig();
      } catch (e) {
        expect(String(e)).not.toMatch(/hunter2|AccountKey=abc|LS0t/);
      }
    }
  });
});

describe("network exposure", () => {
  it("won't run without sign-in unless only this computer can connect", async () => {
    await expect(startServer({ port: 0 })).rejects.toThrow(/Choose how people sign in/);
    await expect(startServer({ port: 0, devAuthRole: "admin", host: "0.0.0.0" })).rejects.toThrow(/would let other computers in/);
    await expect(startServer({ port: 0, tenantId: "contoso.com", portalClientId: "11111111-2222-3333-4444-555555555555" })).rejects.toThrow(/ENTRA_TENANT_ID must be the ID/);
    process.env.ENTRA_TENANT_ID = ' "11111111-2222-3333-4444-55555555ABCD" ';
    expect(loadConfig().tenantId).toBe("11111111-2222-3333-4444-55555555abcd");
    delete process.env.ENTRA_TENANT_ID;
    expect(loadConfig().host).toBe("127.0.0.1");
    const { server, close } = await startServer({ port: 0, devAuthRole: "admin" });
    expect((server.address() as { address: string }).address).toBe("127.0.0.1");
    await close();
  });

  it("without sign-in, ignores other host names and other web sites", async () => {
    const rt = createRuntime({ component: "test", logger: silentLogger });
    const app = createApp({ service: rt.service, logger: silentLogger, localOnly: true, authenticate: async () => ({ id: "dev", displayName: "d", roles: new Set(["admin"]), via: "http" }) });
    const status = async (headers: Record<string, string>) => (await app.request("/api/me", { headers })).status;
    expect(await status({ host: "localhost:8080" })).toBe(200);
    expect(await status({ host: "localhost:8080", origin: "http://localhost:8080" })).toBe(200);
    expect(await status({ host: "evil.example" })).toBe(403);
    expect(await status({ host: "localhost.evil.example" })).toBe(403);
    expect(await status({ host: "localhost:8080", origin: "https://evil.example" })).toBe(403);
    await rt.close();
  });
});

describe("Entra sign-in page", () => {
  it("blank.html runs MSAL's redirect bridge, and the server lets it work", async () => {
    // MSAL 5 popups hang on a page that doesn't load this script.
    expect(readFileSync("apps/web/public/blank.html", "utf8")).toContain('src="/redirect.js"');
    expect(readFileSync("apps/web/src/redirect.ts", "utf8")).toContain("broadcastResponseToMainFrame()");
    const rt = createRuntime({ component: "test", logger: silentLogger });
    const app = createApp({ service: rt.service, logger: silentLogger, staticDir: "apps/web/public", authenticate: async () => { throw new Error("not needed"); } });
    const page = await app.request("/blank.html");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
    expect(page.headers.get("referrer-policy")).toBe("same-origin"); // Easy Auth needs a Referer on POSTs
    expect((await app.request("/healthz")).headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await rt.close();
  });
});

describe("worker schedule", () => {
  it("runs scheduled scans and stops when asked", async () => {
    const rt = createRuntime({ component: "test", logger: silentLogger });
    const stop = new AbortController();
    const deps = { meta: rt.meta, blobs: rt.blobs, launcher: rt.launcher, source: new SyntheticTenantSource({ items: 500 }), workDir: rt.config.tempDir, logger: silentLogger, pollSeconds: 0.2 };
    const done = runWorker({ ...deps, schedules: [{ name: "scheduled", cron: "* * * * * *", depth: ["structure", "content"], mode: "incremental" }], signal: stop.signal });
    let scans = await rt.meta.listScans(5);
    for (let i = 0; i < 150 && !scans.some((s) => s.status === "completed"); i++) {
      await new Promise((r) => setTimeout(r, 200));
      scans = await rt.meta.listScans(5);
    }
    stop.abort();
    await done;
    expect(scans.find((s) => s.status === "completed")).toMatchObject({ trigger: "scheduled", requestedBy: "schedule:scheduled" });
    await expect(runWorker({ ...deps, schedules: [{ name: "full", cron: "not cron", depth: ["structure"], mode: "full" }] })).rejects.toThrow(/Bad schedule for full scans/);
    await expect(runWorker({ ...deps, timezone: "Mars/Olympus", schedules: [{ name: "full", cron: "0 1 * * *", depth: ["structure"], mode: "full" }] })).rejects.toThrow(/Bad schedule/);
    await rt.close();
  });
});

describe("signing with a key SODA doesn't hold", () => {
  it.runIf(process.platform !== "win32")("builds a client assertion Entra can verify", async () => {
    const jwt = await signedAssertion({ tenantId: "t", scannerClientId: "app" }, {
      thumbprint: async () => "thumb",
      // Signs a digest, as Windows and Key Vault do: PSS over an already-hashed value.
      sign: async (digest) => pssSignDigest(digest),
    })();
    const { payload, protectedHeader } = await jwtVerify(jwt, createPublicKey(privateKey), { audience: "https://login.microsoftonline.com/t/oauth2/v2.0/token", issuer: "app" });
    expect(payload.sub).toBe("app");
    expect(protectedHeader).toMatchObject({ alg: "PS256", "x5t#S256": "thumb" });
  });

  it("rejects something that isn't a thumbprint", () => {
    expect(() => windowsStoreSigner({ thumbprint: "'; whoami" })).toThrow(/40-character/);
  });

  // Creates and deletes a certificate in the user's store, so only where asked for (CI does).
  it.runIf(process.platform === "win32" && process.env.TEST_WINDOWS_CERT === "1")("signs with a non-exportable key in the Windows certificate store", async () => {
    const ps = (c: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command", c], { encoding: "utf8" }).trim();
    const thumbprint = ps("(New-SelfSignedCertificate -Subject 'CN=SODA test' -CertStoreLocation Cert:\\CurrentUser\\My -KeyExportPolicy NonExportable -KeyAlgorithm RSA -KeyLength 2048 -Provider 'Microsoft Software Key Storage Provider').Thumbprint");
    try {
      const cert = new X509Certificate(Buffer.from(ps(`[Convert]::ToBase64String((Get-Item Cert:\\CurrentUser\\My\\${thumbprint}).RawData)`), "base64"));
      const jwt = await signedAssertion({ tenantId: "t", scannerClientId: "app" }, windowsStoreSigner({ thumbprint }))();
      const { protectedHeader } = await jwtVerify(jwt, cert.publicKey, { issuer: "app" });
      expect(protectedHeader["x5t#S256"]).toBe(Buffer.from(cert.fingerprint256.replaceAll(":", ""), "hex").toString("base64url"));
    } finally {
      ps(`Remove-Item Cert:\\CurrentUser\\My\\${thumbprint}`);
    }
  });
});

/** RSASSA-PSS over a precomputed SHA-256 digest , which Node's own API can't do. */
function pssSignDigest(digest: Buffer): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "soda-pss-"));
  writeFileSync(join(dir, "k.pem"), keyPem, { mode: 0o600 });
  writeFileSync(join(dir, "d"), digest);
  return execFileSync("openssl", ["pkeyutl", "-sign", "-inkey", join(dir, "k.pem"), "-in", join(dir, "d"), "-pkeyopt", "digest:sha256", "-pkeyopt", "rsa_padding_mode:pss", "-pkeyopt", "rsa_pss_saltlen:32"]);
}
