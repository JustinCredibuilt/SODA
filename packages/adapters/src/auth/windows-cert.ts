import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

export interface CertSigner {
  /** SHA-256 thumbprint of the certificate, base64url (JWT header x5t#S256). */
  thumbprint(): Promise<string>;
  /** PS256 signature over a SHA-256 digest. */
  sign(digest: Buffer): Promise<Buffer>;
}

// Finds the certificate in the user's store, then the computer's. $env values are not secret.
const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$found = $null
foreach ($loc in 'CurrentUser', 'LocalMachine') {
  try {
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store('My', $loc)
    $store.Open('ReadOnly')
    foreach ($c in $store.Certificates) { if (-not $found -and $c.Thumbprint -eq $env:SODA_PS_THUMBPRINT -and $c.HasPrivateKey) { $found = $c } }
  } catch { }
}
if (-not $found) { [Console]::Error.Write('NOT_FOUND'); exit 3 }
if ($found.NotAfter -lt (Get-Date)) { [Console]::Error.Write('EXPIRED'); exit 4 }
if ($env:SODA_PS_DIGEST) {
  $key = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($found)
  $sig = $key.SignHash([Convert]::FromBase64String($env:SODA_PS_DIGEST), [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pss)
  [Console]::Out.Write([Convert]::ToBase64String($sig))
} else {
  [Console]::Out.Write([Convert]::ToBase64String($found.RawData))
}
`;

/**
 * Signs with a certificate in the Windows certificate store. The private key stays in Windows
 * (it can be non-exportable): SODA only sends a digest to sign and never sees the key.
 */
export function windowsStoreSigner(o: { thumbprint: string; shell?: string }): CertSigner {
  const want = o.thumbprint.replace(/[^0-9a-f]/gi, "").toUpperCase();
  if (want.length !== 40) throw new Error("SODA_CERT_THUMBPRINT must be the certificate's 40-character SHA-1 thumbprint");
  const run = (digest = "") =>
    new Promise<Buffer>((resolve, reject) => {
      const shell = o.shell ?? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
      execFile(shell, args, { windowsHide: true, timeout: 60_000, env: { ...process.env, SODA_PS_THUMBPRINT: want, SODA_PS_DIGEST: digest } }, (err, stdout, stderr) => {
        if (!err) return resolve(Buffer.from(stdout.trim(), "base64"));
        if (stderr.includes("NOT_FOUND")) return reject(new Error(`No certificate with thumbprint ${want} and a private key that this Windows account can use (looked in CurrentUser\\My and LocalMachine\\My)`));
        if (stderr.includes("EXPIRED")) return reject(new Error(`Certificate ${want} has expired`));
        reject(new Error(`Windows couldn't sign with certificate ${want}: ${stderr.trim().slice(0, 400) || err.message.split("\n")[0]!.slice(0, 200)}`));
      });
    });
  let x5t: string | undefined;
  return {
    async thumbprint() {
      return (x5t ??= createHash("sha256").update(await run()).digest("base64url"));
    },
    sign: (digest) => run(digest.toString("base64")),
  };
}
