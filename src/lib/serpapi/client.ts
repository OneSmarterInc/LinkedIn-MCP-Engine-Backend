/**
 * One way to search Google for the whole backend, with several keys from several services (services.ts).
 *
 * Keys: SERPAPI_KEY / SERPER_API_KEY from .env plus the keys added in the portal (SerpKeyStore), each tagged with its
 * service. Before the first search every key gets a free check. Cheaper services go first (Serper, then SerpApi),
 * and within a service the key with the most searches left. When a key is out of searches it is marked used up and
 * the same search is sent again with the next key; a wrong key is marked and skipped. Searches a service cannot do
 * (Google Jobs on Serper) only use keys whose service can. When no key is left, SerpApiKeysUsedUpError is thrown:
 * callers save what they have and stop.
 */
import { logger } from "../logger.js";
import { SerpKeyStore, type KeyState, type KeyStatus } from "./key-store.js";
import { serpapi, serviceOf, type FetchLike, type KeyProblem, type ServiceName } from "./services.js";

export type { FetchLike, KeyProblem, ServiceName };

/** A key that cannot be used and no other key is left (all used up or wrong). */
export class SerpApiKeysUsedUpError extends Error {
  override name = "SerpApiKeysUsedUpError";
  constructor(message: string, readonly resetsAt?: string) { super(message); }
}

export interface PoolKey extends KeyState { id: string; label: string; key: string; source: "env" | "portal"; service: ServiceName }

export interface SerpResult { ok: boolean; status: number; body: Record<string, unknown> & { error?: string }; keyLabel: string }

export interface SerpClient {
  /** A search with SerpApi-style parameters (engine, q, num, start, hl, gl); the answer is in SerpApi's shape. */
  search(params: Record<string, string>, opts?: { timeoutMs?: number }): Promise<SerpResult>;
  /** Searches sent by this client (successful or not). */
  readonly used: number;
  /** Current state of every key (no key text). */
  keys(): Array<Omit<PoolKey, "key"> & { last4: string }>;
}

/** What a SerpApi answer says about the key itself (not about the search). */
export const keyProblem = (status: number, error = ""): KeyProblem => serpapi.problem(status, error);

/**
 * Why a request never got an answer, in words: Node's fetch only says "fetch failed" and keeps the real reason
 * (no internet, name lookup, firewall, certificate) in err.cause.
 */
export function networkReason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return "no answer within 15 s";
  const code = e?.cause?.code ?? "";
  const known: Record<string, string> = {
    ENOTFOUND: "the search service could not be found (no internet, or DNS blocked)",
    EAI_AGAIN: "the search service could not be found right now (DNS)",
    ECONNREFUSED: "connection refused (firewall or proxy)",
    ECONNRESET: "connection cut (firewall, antivirus or proxy)",
    ETIMEDOUT: "connection timed out (firewall or slow network)",
    UND_ERR_CONNECT_TIMEOUT: "connection timed out (firewall or slow network)",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "certificate not trusted (antivirus or company proxy inspects HTTPS)",
    SELF_SIGNED_CERT_IN_CHAIN: "certificate not trusted (antivirus or company proxy inspects HTTPS)",
    CERT_HAS_EXPIRED: "certificate expired (check the PC's date and time)",
  };
  if (known[code]) return `${known[code]} [${code}]`;
  return [e?.message, e?.cause?.code, e?.cause?.message].filter(Boolean).join(": ") || "unknown network error";
}

/** First day of next month (UTC): when a free plan's searches come back. Only shown to people; checks decide. */
export function nextMonthStart(d = new Date()): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

export class PooledSerpClient implements SerpClient {
  private readonly pool: PoolKey[];
  private checked: Promise<void> | undefined;
  private sent = 0;
  private readonly cooling = new Map<string, number>();

  constructor(
    keys: PoolKey[],
    private readonly fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly store?: SerpKeyStore,
    private readonly checkFirst = true,
  ) {
    this.pool = keys;
  }

  get used(): number { return this.sent; }

  keys() {
    return this.pool.map(({ key, ...k }) => ({ ...k, last4: key.slice(-4) }));
  }

  private save(k: PoolKey, s: Partial<KeyState>): void {
    Object.assign(k, s);
    if (k.source === "portal") {
      try { this.store?.setState(k.id, s); } catch (err) { logger.warn({ err: (err as Error).message }, "could not save SerpApi key state"); }
    }
  }

  /** Free account check for one key. Never throws. */
  async checkKey(k: PoolKey, attempt = 1): Promise<void> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      const a = await serviceOf(k.service).account(k.key, this.fetchFn, ctl.signal);
      const at = new Date().toISOString();
      if (a.problem === "invalid") { this.save(k, { status: "invalid", checked_at: at, last_error: a.error ?? "key refused" }); return; }
      if (a.error) { this.save(k, { checked_at: at, last_error: a.error }); return; }
      if (a.searchesLeft === undefined) { this.save(k, { status: k.status === "used_up" ? "used_up" : "active", checked_at: at, last_error: null }); return; }
      this.save(k, {
        status: a.searchesLeft > 0 ? "active" : "used_up", searches_left: a.searchesLeft, searches_per_month: a.perMonth ?? k.searches_per_month,
        used_up_until: a.searchesLeft > 0 ? null : nextMonthStart(), checked_at: at, last_error: null,
      });
    } catch (err) {
      clearTimeout(timer);
      // A dropped connection is common on the first call; one more try before giving up.
      if (attempt < 2) return this.checkKey(k, attempt + 1);
      this.save(k, { last_error: `account check: ${networkReason(err)}` });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Checks every key (free). Runs once per client unless force is set. */
  checkAll(force = false): Promise<void> {
    if (!this.checked || force) this.checked = Promise.all(this.pool.map((k) => this.checkKey(k))).then(() => undefined);
    return this.checked;
  }

  /** Keys that can do this engine now: cheaper service first, then most searches left. */
  private usable(engine: string): PoolKey[] {
    const t = Date.now();
    return this.pool
      .filter((k) => k.status !== "invalid" && k.status !== "used_up" && (this.cooling.get(k.id) ?? 0) <= t && serviceOf(k.service).supports(engine))
      .sort((a, b) => serviceOf(a.service).order - serviceOf(b.service).order || (b.searches_left ?? 1) - (a.searches_left ?? 1));
  }

  private noKeyLeft(): SerpApiKeysUsedUpError {
    if (!this.pool.length) return new SerpApiKeysUsedUpError(NO_KEY_MESSAGE);
    const resets = this.pool.map((k) => k.used_up_until).filter((x): x is string => !!x).sort()[0];
    const list = this.pool.map((k) => `${k.label} (…${k.key.slice(-4)}): ${k.status === "invalid" ? "wrong key" : k.status === "used_up" ? "used up" : "paused"}`).join("; ");
    return new SerpApiKeysUsedUpError(`All search keys are used up or wrong. ${list}.${resets ? ` First reset about ${resets.slice(0, 10)}.` : ""}`, resets);
  }

  async search(params: Record<string, string>, opts: { timeoutMs?: number } = {}): Promise<SerpResult> {
    if (this.checkFirst) await this.checkAll();
    const timeoutMs = opts.timeoutMs ?? Number(process.env.SERPAPI_TIMEOUT_MS ?? 60_000);
    const engine = params.engine ?? "google";
    for (;;) {
      const k = this.usable(engine)[0];
      if (!k) throw this.noKeyLeft();
      const svc = serviceOf(k.service);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let answer;
      try {
        this.sent += 1;
        answer = await svc.search(k.key, params, this.fetchFn, ctl.signal);
      } finally {
        clearTimeout(timer);
      }
      const { ok, status, body } = answer;
      const problem = svc.problem(status, body.error);
      const who = `${svc.label} key ${k.label}`;
      if (problem === "invalid") { this.save(k, { status: "invalid", last_error: body.error ?? `HTTP ${status}`, checked_at: new Date().toISOString() }); logger.warn(`${who} is wrong, trying the next key`); continue; }
      if (problem === "used_up") { this.save(k, { status: "used_up", searches_left: 0, used_up_until: k.service === "serpapi" ? nextMonthStart() : null, last_error: body.error ?? null }); logger.warn(`${who} is used up, switching to the next key`); continue; }
      if (problem === "throttled") { this.cooling.set(k.id, Date.now() + 60 * 60_000); logger.warn(`${who} hit its hourly limit, using another key for an hour`); continue; }
      if (ok && typeof k.searches_left === "number" && k.searches_left > 0) k.searches_left -= 1;
      return { ok, status, body, keyLabel: k.label };
    }
  }
}

/** Keys from .env (SERPAPI_KEY, SERPER_API_KEY) and the portal. Without a store only the .env keys are used. */
export function loadPoolKeys(env: NodeJS.ProcessEnv, store?: SerpKeyStore): PoolKey[] {
  const keys: PoolKey[] = [];
  const blank = { status: "unknown" as KeyStatus, searches_left: null, searches_per_month: null, used_up_until: null, checked_at: null, last_error: null };
  const fromEnv: Array<[string | undefined, ServiceName, string]> = [[env.SERPAPI_KEY, "serpapi", ".env"], [env.SERPER_API_KEY, "serper", ".env Serper"]];
  for (const [raw, service, label] of fromEnv) {
    const key = raw?.trim();
    if (key) keys.push({ id: `env-${service}`, label, key, source: "env", service, ...blank });
  }
  const seen = new Set(keys.map((k) => k.key));
  for (const k of store?.usable() ?? []) {
    if (seen.has(k.key)) continue;
    // A used-up key whose reset date has passed is tried again (the check decides).
    const expired = k.status === "used_up" && k.used_up_until && k.used_up_until <= new Date().toISOString();
    keys.push({
      id: k.id, label: k.label, key: k.key, source: "portal", service: k.service, searches_left: k.searches_left, searches_per_month: k.searches_per_month,
      used_up_until: k.used_up_until, checked_at: k.checked_at, last_error: k.last_error, status: expired ? "unknown" : k.status,
    });
  }
  return keys;
}

let shared: PooledSerpClient | undefined;

/**
 * The process-wide client for the real environment: one key check per run, one count of searches, keys from
 * .env and the portal. With another env object (tests) a fresh client is made that reads only that env's
 * SERPAPI_KEY, plus the key list when that env names SERPAPI_KEYS_DB.
 */
export function getSerpClient(env: NodeJS.ProcessEnv = process.env): PooledSerpClient {
  const real = env === process.env;
  if (real && shared) return shared;
  let store: SerpKeyStore | undefined;
  if (real || env.SERPAPI_KEYS_DB) {
    try { store = new SerpKeyStore(undefined, env); } catch (err) { logger.warn({ err: (err as Error).message }, "SerpApi key list not readable; using SERPAPI_KEY only"); }
  }
  const client = new PooledSerpClient(loadPoolKeys(env, store), undefined, store);
  if (real) shared = client;
  return client;
}

/** Test hook: forget the shared client. */
export function resetSerpClient(): void { shared = undefined; }

export const NO_KEY_MESSAGE = "No search key: add one on the portal's Search keys page (Serper: 2,500 free searches at serper.dev; SerpApi: 250 a month at serpapi.com), or SERPAPI_KEY / SERPER_API_KEY in .env.";

/** One fixed key, no store: for tests and code that is handed a key. */
export function singleKeyClient(apiKey: string, fetchFn?: FetchLike, service: ServiceName = "serpapi"): PooledSerpClient {
  const k = apiKey.trim();
  const keys: PoolKey[] = k ? [{ id: "single", label: "key", key: k, source: "env", service, status: "active", searches_left: null, searches_per_month: null, used_up_until: null, checked_at: null, last_error: null }] : [];
  return new PooledSerpClient(keys, fetchFn, undefined, false);
}
