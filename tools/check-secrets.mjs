// Fails if a file git tracks (or would add) looks like it holds a secret. Prints where, never what.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\0").filter((f) => f && existsSync(f) && statSync(f).isFile());
const badNames = /(^|\/)(soda\.env|\.env(\..+)?|.+\.(pem|pfx|p12|key|cred))$|(^|\/)\.soda[^/]*\//;
const patterns = {
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/]{40}/,
  "storage key": /AccountKey=(?!Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq)[A-Za-z0-9+/]{40}/, // the exception is Azurite's published test key
  "JWT": /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  "GitHub token": /\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60})/,
  "Tailscale key": /\btskey-(auth|client|api)-[A-Za-z0-9]{8,}/,
  "AWS key": /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  "Entra client secret": /\b[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}/,
  "secret in a URL": /[?&](sig|client_secret)=[A-Za-z0-9%+/]{30}/,
};
const hits = [];
for (const f of files) {
  if (badNames.test(f)) hits.push(`${f}: this kind of file must not be in the repository`);
  if (/\.(png|ico|woff2|wav)$/.test(f)) continue;
  readFileSync(f, "utf8").split("\n").forEach((line, i, all) => {
    const text = line.includes("-----BEGIN") ? all.slice(i, i + 3).join("\n") : line;
    for (const [what, re] of Object.entries(patterns)) if (re.test(text)) hits.push(`${f}:${i + 1}: looks like a ${what}`);
  });
}
if (hits.length) {
  console.error(hits.join("\n"));
  console.error("\nRemove it and replace the credential: anything committed must be treated as leaked.");
  process.exit(1);
}
console.log(`No secrets found in ${files.length} files.`);
