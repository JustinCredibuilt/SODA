import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { Secret, SodaError } from "@soda/core";

/** Settings that hold a secret. They're accepted from the process environment only, never from soda.env. */
export const secretVariables = ["SODA_CERT_PEM", "SODA_STORAGE_CONNECTION_STRING", "AZURE_CLIENT_SECRET", "AZURE_CLIENT_CERTIFICATE_PASSWORD", "TS_AUTHKEY"] as const;

const looksSecret = /PRIVATE KEY|AccountKey=|SharedAccessSignature=|\beyJ[\w-]{20,}\.|\btskey-|[?&]sig=/i;

export function settingsFilePath(home: string): string {
  return resolve(process.env.SODA_ENV_FILE || resolve(home, "soda.env"));
}

/**
 * Loads non-secret settings from soda.env (in the data folder, or SODA_ENV_FILE). Real environment
 * variables win. Start-up stops if the file contains a secret, so one can't end up there unnoticed.
 */
export function loadSettingsFile(home: string): string | undefined {
  const file = settingsFilePath(home);
  if (!existsSync(file)) {
    if (process.env.SODA_ENV_FILE) throw new SodaError("VALIDATION", `SODA_ENV_FILE points to a file that doesn't exist: ${file}`);
    return undefined;
  }
  const values = parseEnv(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  for (const [k, v] of Object.entries(values)) {
    if (!v) continue;
    // Name the setting, never the value.
    if ((secretVariables as readonly string[]).includes(k) || /SECRET|PASSWORD/i.test(k) || looksSecret.test(v))
      throw new SodaError("VALIDATION", `${file} contains a secret (${k}). SODA doesn't read secrets from files like this. Remove it, replace the credential if anyone else could have seen it, and see docs/credentials.md.`);
    if (k === "SODA_HOME" || k === "SODA_ENV_FILE") throw new SodaError("VALIDATION", `${k} can't be set in ${file}: it decides where that file is. Set it as an environment variable.`);
  }
  for (const [k, v] of Object.entries(values)) if (v && !process.env[k]) process.env[k] = v;
  return file;
}

const taken = new Map<string, Secret>();

/** Reads a secret variable once and removes it from the environment, so child processes and crash dumps of process.env don't carry it. */
export function takeSecret(name: (typeof secretVariables)[number]): Secret | undefined {
  const v = process.env[name];
  if (v) {
    taken.set(name, new Secret(name === "SODA_CERT_PEM" ? normalisePem(v) : v));
    delete process.env[name];
  }
  return taken.get(name);
}

/** Secret stores often flatten line breaks: accepts a normal PEM, one with literal \n, or the whole PEM base64-encoded. */
function normalisePem(raw: string): string {
  let s = raw.trim();
  if (!s.includes("-----BEGIN")) s = Buffer.from(s, "base64").toString("utf8");
  s = s.replaceAll("\\n", "\n").replaceAll("\r\n", "\n");
  if (!/-----BEGIN CERTIFICATE-----/.test(s) || !/-----BEGIN (RSA )?PRIVATE KEY-----/.test(s))
    throw new SodaError("VALIDATION", "SODA_CERT_PEM must hold both the certificate and its unencrypted private key in PEM format (plain, or base64-encoded)");
  return s.trim() + "\n";
}
