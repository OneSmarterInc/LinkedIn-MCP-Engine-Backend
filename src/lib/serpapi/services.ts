/**
 * The search services a key can belong to. Each one turns our search parameters into its own request and its
 * answer back into SerpApi's shape ({ organic_results: [{ title, link, snippet }] }), so callers never see the
 * difference. Adding a service = one more entry here.
 *
 *   serpapi  serpapi.com             every engine (google, google_jobs); free account check
 *   serper   google.serper.dev       Google web results only; 2,500 free searches per account, then about $1 / 1,000
 */

export type ServiceName = "serpapi" | "serper";
export const SERVICES: readonly ServiceName[] = ["serpapi", "serper"];

export type FetchLike = (url: string, init: { signal: AbortSignal; headers: Record<string, string>; method?: string; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type KeyProblem = "used_up" | "invalid" | "throttled" | undefined;

export interface Answer { ok: boolean; status: number; body: Record<string, unknown> & { error?: string } }
export interface Account { problem?: KeyProblem; searchesLeft?: number; perMonth?: number; error?: string }

export interface SearchService {
  name: ServiceName;
  label: string;
  /** Lower goes first: cheaper and free services are used before the others. */
  order: number;
  supports(engine: string): boolean;
  search(key: string, params: Record<string, string>, f: FetchLike, signal: AbortSignal): Promise<Answer>;
  /** Free check of the key; undefined searchesLeft = the service does not say. */
  account(key: string, f: FetchLike, signal: AbortSignal): Promise<Account>;
  problem(status: number, error?: string): KeyProblem;
}

const json = async (res: { json(): Promise<unknown> }) => ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

// ---------- SerpApi ----------

const SERPAPI_OUT = /run out of searches|out of searches|searches (?:for this month )?(?:are )?used up|plan.*limit|monthly.*(?:limit|quota)/i;
const SERPAPI_BAD_KEY = /invalid api key|api key.*(?:invalid|not found)/i;

export const serpapi: SearchService = {
  name: "serpapi",
  label: "SerpApi",
  order: 2,
  supports: () => true,
  problem(status, error = "") {
    if (status === 401 || SERPAPI_BAD_KEY.test(error)) return "invalid";
    if (SERPAPI_OUT.test(error)) return "used_up";
    if (status === 429) return /hour/i.test(error) ? "throttled" : "used_up";
    return undefined;
  },
  async search(key, params, f, signal) {
    const res = await f(`https://serpapi.com/search.json?${new URLSearchParams({ ...params, api_key: key })}`, { signal, headers: { accept: "application/json" } });
    const body = (await json(res)) as Answer["body"];
    return { ok: res.ok && !body.error, status: res.status, body };
  },
  async account(key, f, signal) {
    const res = await f(`https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`, { signal, headers: { accept: "application/json" } });
    const b = (await json(res)) as { error?: string; total_searches_left?: number; plan_searches_left?: number; searches_per_month?: number };
    if (this.problem(res.status, b.error) === "invalid") return { problem: "invalid", error: b.error ?? `HTTP ${res.status}` };
    const left = b.total_searches_left ?? b.plan_searches_left;
    if (!res.ok || typeof left !== "number") return { error: b.error ?? `account check HTTP ${res.status}` };
    return { searchesLeft: left, perMonth: b.searches_per_month };
  },
};

// ---------- Serper ----------

const SERPER_OUT = /not enough credits|no credits|credits? (?:exhausted|used up)|insufficient|quota/i;
const SERPER_BAD_KEY = /unauthori[sz]ed|invalid api key|api key/i;

interface SerperOrganic { title?: string; link?: string; snippet?: string }

export const serper: SearchService = {
  name: "serper",
  label: "Serper",
  order: 1,
  supports: (engine) => !engine || engine === "google",
  problem(status, error = "") {
    if (status === 401 || status === 403 || SERPER_BAD_KEY.test(error)) return "invalid";
    if (status === 402 || SERPER_OUT.test(error)) return "used_up";
    if (status === 429) return "throttled";
    return undefined;
  },
  async search(key, params, f, signal) {
    const start = Number(params.start ?? 0);
    const req = { q: params.q ?? "", num: Number(params.num ?? 10), gl: params.gl ?? "us", hl: params.hl ?? "en", ...(start ? { page: Math.floor(start / 10) + 1 } : {}) };
    const res = await f("https://google.serper.dev/search", {
      signal, method: "POST", body: JSON.stringify(req),
      headers: { "X-API-KEY": key, "content-type": "application/json", accept: "application/json" },
    });
    const b = await json(res);
    const error = res.ok ? undefined : String(b.message ?? b.error ?? `HTTP ${res.status}`);
    const organic = Array.isArray(b.organic) ? (b.organic as SerperOrganic[]) : [];
    return {
      ok: res.ok && !error,
      status: res.status,
      body: { organic_results: organic.map((o) => ({ title: o.title ?? "", link: o.link ?? "", snippet: o.snippet ?? "" })), ...(error ? { error } : {}) },
    };
  },
  async account(key, f, signal) {
    const res = await f("https://google.serper.dev/account", { signal, headers: { "X-API-KEY": key, accept: "application/json" } });
    const b = await json(res);
    const error = res.ok ? undefined : String(b.message ?? `HTTP ${res.status}`);
    if (this.problem(res.status, error) === "invalid") return { problem: "invalid", error };
    // Serper's dashboard shows credits; the API may not. A key that is not refused is taken as usable.
    return typeof b.balance === "number" ? { searchesLeft: b.balance } : {};
  },
};

export const SERVICE: Record<ServiceName, SearchService> = { serpapi, serper };

export const serviceOf = (name: string | undefined): SearchService => SERVICE[(name as ServiceName) ?? "serpapi"] ?? serpapi;
