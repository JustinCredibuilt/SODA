/**
 * A secret value that can't be printed by accident: string conversion, JSON and console.log all
 * show "[secret]". Call reveal() only at the point where an SDK needs the value.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
    known.add(value);
  }

  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[secret]";
  }
  toJSON(): string {
    return "[secret]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[secret]";
  }
}

const known = new Set<string>();

const patterns: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  [/\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, "[token]"],
  [/\btskey-[\w-]+/g, "[tailscale key]"],
  [/\b(Bearer\s+)[\w.~+/=-]{8,}/gi, "$1[token]"],
  [/\b(AccountKey|SharedAccessSignature|SharedAccessKey)=[^;"\s\\]+/gi, "$1=[secret]"],
  [/([?&;](?:sig|code|access_token|client_secret|client_assertion)=)[^&;"\s\\]+/gi, "$1[secret]"],
];

/** Removes known secrets, and anything that looks like a key or token, from text about to be logged, stored or shown. */
export function redact(text: string): string {
  let s = text;
  for (const v of known) {
    if (v.length < 8) continue;
    s = s.replaceAll(v, "[secret]");
    const escaped = JSON.stringify(v).slice(1, -1); // as it appears inside a JSON log line
    if (escaped !== v) s = s.replaceAll(escaped, "[secret]");
  }
  for (const [re, to] of patterns) s = s.replace(re, to);
  return s;
}
