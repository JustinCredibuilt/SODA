import { SodaError, type Logger, type ScannerAuth } from "@soda/core";

export interface GraphClientOptions {
  auth: ScannerAuth;
  logger: Logger;
  /** Initial and maximum concurrent requests per host. */
  concurrency?: number;
  maxConcurrency?: number;
  userAgent?: string;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

const GRAPH = "https://graph.microsoft.com";

/**
 * Read-only HTTP client for Microsoft Graph and SharePoint REST.
 * - Rejects anything but GET (and $batch POSTs whose inner requests are all GET).
 * - Per-host adaptive concurrency: +1 slot per clean minute, halve on 429/503.
 * - Honours Retry-After; exponential backoff with jitter for 5xx/network errors.
 */
export class GraphClient {
  private readonly hosts = new Map<string, HostLimiter>();
  private calls = 0;
  /** Wall-clock time during which at least one request was waiting out a throttle (overlapping waits count once). */
  private throttledMs = 0;
  private throttleEnd = 0;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: GraphClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  private noteThrottle(ms: number) {
    const now = Date.now();
    const end = now + ms;
    this.throttledMs += Math.max(0, end - Math.max(now, this.throttleEnd));
    this.throttleEnd = Math.max(this.throttleEnd, end);
  }

  counters() {
    return { apiCalls: this.calls, throttledSeconds: Math.round(this.throttledMs / 1000) };
  }

  /** GET a Graph path ("/sites/...") or an absolute URL (nextLink / SharePoint REST). */
  async get<T = unknown>(pathOrUrl: string, opts: { headers?: Record<string, string>; resource?: string } = {}): Promise<T> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${GRAPH}/v1.0${pathOrUrl}`;
    return (await this.request("GET", url, undefined, opts)) as T;
  }

  /** Follow @odata.nextLink pages. Yields `value` arrays. */
  async *pages<T = unknown>(pathOrUrl: string, opts: { headers?: Record<string, string> } = {}): AsyncIterable<{ value: T[]; raw: Record<string, unknown> }> {
    let next: string | undefined = pathOrUrl;
    while (next) {
      const page: Record<string, unknown> = await this.get<Record<string, unknown>>(next, opts);
      yield { value: (page.value as T[]) ?? [], raw: page };
      next = page["@odata.nextLink"] as string | undefined;
    }
  }

  /**
   * JSON $batch of GET requests (max 20). Returns bodies in request order; failed items as GraphHttpError.
   * Items throttled inside the batch (429/503) are retried, honouring their Retry-After.
   */
  async batch<T = unknown>(paths: string[]): Promise<(T | GraphHttpError)[]> {
    if (paths.length > 20) throw new SodaError("VALIDATION", "Graph $batch allows at most 20 requests");
    const out: (T | GraphHttpError)[] = new Array(paths.length);
    let pending = paths.map((_, i) => i);
    for (let round = 0; pending.length; round++) {
      const body = { requests: pending.map((i) => ({ id: String(i), method: "GET", url: paths[i] })) };
      const res = (await this.request("POST", `${GRAPH}/v1.0/$batch`, body, {})) as { responses: { id: string; status: number; body: unknown; headers?: Record<string, string> }[] };
      const retry: number[] = [];
      let waitMs = 0;
      for (const r of res.responses) {
        const i = Number(r.id);
        if (r.status >= 200 && r.status < 300) out[i] = r.body as T;
        else if ((r.status === 429 || r.status === 503) && round < 4) {
          retry.push(i);
          const ra = Number(r.headers?.["Retry-After"] ?? r.headers?.["retry-after"]);
          waitMs = Math.max(waitMs, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) * 1000 : backoff(round));
        } else out[i] = new GraphHttpError(r.status, paths[i]!, JSON.stringify(r.body ?? "").slice(0, 300));
      }
      if (retry.length) {
        this.noteThrottle(waitMs);
        await sleep(waitMs);
      }
      pending = retry;
    }
    return out;
  }

  private limiter(host: string): HostLimiter {
    let l = this.hosts.get(host);
    if (!l) {
      l = new HostLimiter(this.o.concurrency ?? 4, this.o.maxConcurrency ?? 12);
      this.hosts.set(host, l);
    }
    return l;
  }

  private async request(method: "GET" | "POST", url: string, body: unknown, opts: { headers?: Record<string, string>; resource?: string }): Promise<unknown> {
    guardReadOnly(method, url, body);
    const u = new URL(url);
    const resource = opts.resource ?? `${u.protocol}//${u.host}`;
    const limiter = this.limiter(u.host);
    const maxRetries = this.o.maxRetries ?? 6;
    for (let attempt = 0; ; attempt++) {
      await limiter.acquire();
      let res: Response;
      try {
        const token = await this.o.auth.getToken(resource);
        this.calls++;
        res = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            // Graph rejects SharePoint's "odata=nometadata" with 400; SharePoint REST wants it.
            Accept: u.host === "graph.microsoft.com" || u.host.startsWith("graph.") ? "application/json" : "application/json;odata=nometadata",
            "User-Agent": this.o.userAgent ?? "NONISV|SODA|SODA/0.1",
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...opts.headers,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        limiter.release(false);
        if (attempt >= maxRetries) throw e;
        await sleep(backoff(attempt));
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        limiter.release(true);
        const wait = retryAfterMs(res) ?? backoff(attempt);
        this.noteThrottle(wait);
        this.o.logger.debug("throttled", { host: u.host, status: res.status, waitMs: wait });
        if (attempt >= maxRetries) throw new SodaError("UNAVAILABLE", `Throttled by ${u.host} too many times`);
        await sleep(wait);
        continue;
      }
      limiter.release(false);
      if (res.status >= 500 && attempt < maxRetries) {
        await sleep(backoff(attempt));
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new GraphHttpError(res.status, url, await safeText(res));
      if (res.status === 404) throw new GraphHttpError(404, url, await safeText(res));
      if (res.status === 410) throw new GraphHttpError(410, url, await safeText(res)); // delta token expired
      if (!res.ok) throw new GraphHttpError(res.status, url, await safeText(res));
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
  }
}

export class GraphHttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} for ${redact(url)}: ${body.slice(0, 300)}`);
    this.name = "GraphHttpError";
  }
}

/** SODA never changes tenant data. */
export function guardReadOnly(method: string, url: string, body: unknown): void {
  if (method === "GET") return;
  const isBatch = method === "POST" && /\/\$batch$/.test(new URL(url).pathname);
  const allGet = isBatch && Array.isArray((body as { requests?: unknown[] })?.requests) && (body as { requests: { method: string }[] }).requests.every((r) => r.method === "GET");
  if (!allGet) throw new SodaError("FORBIDDEN", `Blocked ${method} ${redact(url)}: SODA is read-only`);
}

class HostLimiter {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  private lastThrottle = 0;
  private lastGrow = Date.now();

  constructor(
    private limit: number,
    private readonly max: number,
  ) {}

  async acquire(): Promise<void> {
    if (Date.now() - this.lastGrow > 60_000 && Date.now() - this.lastThrottle > 60_000 && this.limit < this.max) {
      this.limit++;
      this.lastGrow = Date.now();
    }
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
  }

  release(throttled: boolean): void {
    this.active--;
    if (throttled) {
      this.lastThrottle = Date.now();
      this.limit = Math.max(1, Math.floor(this.limit / 2));
    }
    while (this.active < this.limit && this.waiters.length) {
      this.waiters.shift()!();
      break;
    }
  }
}

function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("Retry-After");
  if (!h) return undefined;
  const s = Number(h);
  if (!Number.isNaN(s)) return Math.max(1000, s * 1000);
  const d = Date.parse(h);
  return Number.isNaN(d) ? undefined : Math.max(1000, d - Date.now());
}

function backoff(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function redact(url: string): string {
  return url.replace(/(token|\$skiptoken|\$deltatoken)=[^&]+/gi, "$1=…");
}
