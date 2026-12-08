import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import { openLedger } from "../../src/core/db.js";
import { keyProblem, networkReason, loadPoolKeys, PooledSerpClient, SerpApiKeysUsedUpError, type FetchLike, type PoolKey } from "../../src/lib/serpapi/client.js";
import { SerpKeyStore } from "../../src/lib/serpapi/key-store.js";

const KEY_A = "a".repeat(40) + "AAAA";
const KEY_B = "b".repeat(40) + "BBBB";

const pk = (id: string, key: string, over: Partial<PoolKey> = {}): PoolKey => ({
  id, label: id, key, source: "portal", service: "serpapi", status: "unknown", searches_left: null, searches_per_month: null, used_up_until: null, checked_at: null, last_error: null, ...over,
});

/** A fake SerpApi: per key, how many searches are left; records which key each search used. */
function fakeSerp(left: Record<string, number | "invalid">) {
  const used: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    const u = new URL(url);
    const key = u.searchParams.get("api_key") ?? "";
    const l = left[key];
    if (l === "invalid" || l === undefined) return { ok: false, status: 401, json: async () => ({ error: "Invalid API key. Your API key should be here: https://serpapi.com/manage-api-key" }) };
    if (u.pathname.endsWith("/account.json")) return { ok: true, status: 200, json: async () => ({ total_searches_left: l, searches_per_month: 250 }) };
    if (l <= 0) return { ok: false, status: 429, json: async () => ({ error: "Your account has run out of searches." }) };
    left[key] = l - 1;
    used.push(key.slice(-4));
    return { ok: true, status: 200, json: async () => ({ organic_results: [] }) };
  };
  return { fetchFn, used };
}

describe("SerpApi key list (stored, encrypted)", () => {
  it("adds, hides and protects keys", () => {
    const s = new SerpKeyStore(":memory:", {});
    const k = s.add("Aayush", KEY_A);
    expect(k).toMatchObject({ label: "Aayush", last4: "AAAA", enabled: true, status: "unknown" });
    expect(JSON.stringify(s.list())).not.toContain(KEY_A);
    expect(s.usable()[0]!.key).toBe(KEY_A);
    expect(() => s.add("again", KEY_A)).toThrow(/already/);
    expect(() => s.add("bad", "not a key!")).toThrow(/does not look like/);
    s.setEnabled(k.id, false);
    expect(s.usable()).toHaveLength(0);
    s.remove(k.id);
    expect(s.list()).toHaveLength(0);
  });

  it("reads keys from .env and the list, without doubles", () => {
    const s = new SerpKeyStore(":memory:", {});
    s.add("Team", KEY_B);
    s.add("Same as env", KEY_A);
    const keys = loadPoolKeys({ SERPAPI_KEY: KEY_A }, s);
    expect(keys.map((k) => k.label)).toEqual([".env", "Team"]);
  });
});

describe("network errors in words", () => {
  it("names the real reason behind fetch failed", () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    expect(networkReason(err)).toMatch(/could not be found.*ENOTFOUND/);
    expect(networkReason(Object.assign(new TypeError("fetch failed"), { cause: { code: "X1", message: "odd" } }))).toBe("fetch failed: X1: odd");
  });
});

describe("switching keys", () => {
  it("tells key problems apart from search problems", () => {
    expect(keyProblem(429, "Your account has run out of searches.")).toBe("used_up");
    expect(keyProblem(401, "")).toBe("invalid");
    expect(keyProblem(429, "Hourly searches limit reached")).toBe("throttled");
    expect(keyProblem(200, "Google hasn't returned any results for this query.")).toBeUndefined();
  });

  it("starts with the key that has most searches left, and moves on when it runs out", async () => {
    const f = fakeSerp({ [KEY_A]: 1, [KEY_B]: 3 });
    const c = new PooledSerpClient([pk("A", KEY_A), pk("B", KEY_B)], f.fetchFn);
    for (let i = 0; i < 4; i++) await c.search({ q: "x" });
    expect(f.used[0]).toBe("BBBB");
    expect(f.used.filter((k) => k === "BBBB")).toHaveLength(3);
    expect(f.used.filter((k) => k === "AAAA")).toHaveLength(1);
    await expect(c.search({ q: "x" })).rejects.toBeInstanceOf(SerpApiKeysUsedUpError);
  });

  it("sends the same search again with the next key when one runs out mid-run", async () => {
    const left: Record<string, number> = { [KEY_A]: 5, [KEY_B]: 5 };
    const f = fakeSerp(left);
    const c = new PooledSerpClient([pk("A", KEY_A), pk("B", KEY_B)], f.fetchFn);
    await c.checkAll();
    left[KEY_A] = 0; left[KEY_B] = 0; // both used elsewhere since the check
    left[KEY_B] = 1;
    const r = await c.search({ q: "x" });
    expect(r.ok).toBe(true);
    expect(c.keys().find((k) => k.id === "A")?.status).toBe("used_up");
  });

  it("skips a wrong key and saves its state", async () => {
    const s = new SerpKeyStore(":memory:", {});
    const bad = s.add("Wrong", KEY_A);
    s.add("Good", KEY_B);
    const f = fakeSerp({ [KEY_A]: "invalid", [KEY_B]: 2 });
    const c = new PooledSerpClient(loadPoolKeys({}, s), f.fetchFn, s);
    await c.search({ q: "x" });
    expect(f.used).toEqual(["BBBB"]);
    expect(s.get(bad.id)?.status).toBe("invalid");
  });

  it("explains when every key is used up", async () => {
    const f = fakeSerp({ [KEY_A]: 0 });
    const c = new PooledSerpClient([pk("Mine", KEY_A)], f.fetchFn);
    await expect(c.search({ q: "x" })).rejects.toThrow(/All search keys are used up.*Mine/);
  });
});

describe("portal routes", () => {
  it("lists, adds, switches off and deletes keys without ever returning the key", async () => {
    const serpFetch: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ total_searches_left: 120, searches_per_month: 250 }) });
    const app = await buildApp({ gw: () => { throw new Error("no sheet"); }, ledger: openLedger(":memory:"), env: { SERPAPI_KEYS_DB: ":memory:" }, serpFetch });
    const H = { "x-requested-with": "outreach-console" };
    expect((await app.inject({ method: "GET", url: "/api/serpapi-keys" })).json()).toMatchObject({ keys: [], env_keys: [], services: [{ name: "serpapi" }, { name: "serper" }] });
    const bad = await app.inject({ method: "POST", url: "/api/serpapi-keys", headers: H, payload: { label: "x", key: "short" } });
    expect(bad.statusCode).toBe(400);
    const added = await app.inject({ method: "POST", url: "/api/serpapi-keys", headers: H, payload: { label: "Aayush", key: KEY_A } });
    expect(added.statusCode).toBe(200);
    expect(added.body).not.toContain(KEY_A);
    expect(added.json().keys[0]).toMatchObject({ label: "Aayush", last4: "AAAA", status: "active", searches_left: 120 });
    const id = added.json().keys[0].id as string;
    const ser = await app.inject({ method: "POST", url: "/api/serpapi-keys", headers: H, payload: { label: "Free", key: "e".repeat(40), service: "serper" } });
    expect(ser.json().keys.map((k: { service: string }) => k.service)).toEqual(["serpapi", "serper"]);
    await app.inject({ method: "POST", url: `/api/serpapi-keys/${ser.json().keys[1].id}/delete`, headers: H, payload: {} });
    const off = await app.inject({ method: "PATCH", url: `/api/serpapi-keys/${id}`, headers: H, payload: { enabled: false } });
    expect(off.json().keys[0].enabled).toBe(false);
    const del = await app.inject({ method: "POST", url: `/api/serpapi-keys/${id}/delete`, headers: H, payload: {} });
    expect(del.json().keys).toEqual([]);
    await app.close();
  });
});

describe("Serper keys", () => {
  const SERPER = "c".repeat(40);
  /** Fake Serper (POST google.serper.dev/search) next to the fake SerpApi above. */
  function both(serperCredits: number) {
    const calls: string[] = [];
    let credits = serperCredits;
    const serp = fakeSerp({ [KEY_A]: 5 });
    const fetchFn: FetchLike = async (url, init) => {
      if (url.startsWith("https://google.serper.dev")) {
        calls.push(`serper ${init.method ?? "GET"} ${url.split("/").pop()}`);
        if (init.headers["X-API-KEY"] !== SERPER) return { ok: false, status: 403, json: async () => ({ message: "Unauthorized." }) };
        if (url.endsWith("/account")) return { ok: true, status: 200, json: async () => ({ balance: credits }) };
        if (credits <= 0) return { ok: false, status: 400, json: async () => ({ message: "Not enough credits" }) };
        credits -= 1;
        const body = JSON.parse(init.body ?? "{}");
        return { ok: true, status: 200, json: async () => ({ organic: [{ title: `r for ${body.q}`, link: "https://x.edu/a", snippet: "s" }] }) };
      }
      calls.push("serpapi");
      return serp.fetchFn(url, init);
    };
    return { fetchFn, calls };
  }

  it("uses Serper first, in SerpApi's answer shape, then SerpApi when Serper runs out", async () => {
    const f = both(1);
    const c = new PooledSerpClient([pk("A", KEY_A), pk("S", SERPER, { service: "serper" })], f.fetchFn);
    const r1 = await c.search({ engine: "google", q: "site:x.edu accounting", num: "10" });
    expect(r1.keyLabel).toBe("S");
    expect(r1.body.organic_results).toEqual([{ title: "r for site:x.edu accounting", link: "https://x.edu/a", snippet: "s" }]);
    const r2 = await c.search({ engine: "google", q: "again" });
    expect(r2.keyLabel).toBe("A");
    expect(c.keys().find((k) => k.id === "S")?.status).toBe("used_up");
    expect(f.calls.filter((x) => x.startsWith("serper POST"))).toHaveLength(2);
  });

  it("sends Google Jobs only to SerpApi keys, and marks a refused Serper key", async () => {
    const f = both(10);
    const c = new PooledSerpClient([pk("A", KEY_A), pk("Bad", "d".repeat(40), { service: "serper" })], f.fetchFn);
    expect((await c.search({ engine: "google_jobs", q: "x" })).keyLabel).toBe("A");
    expect(c.keys().find((k) => k.id === "Bad")?.status).toBe("invalid");
  });

  it("stores the service with the key", () => {
    const s = new SerpKeyStore(":memory:", {});
    expect(s.add("Mine", SERPER, "serper").service).toBe("serper");
    expect(() => s.add("x", KEY_B, "bing" as never)).toThrow(/Unknown service/);
    expect(loadPoolKeys({ SERPER_API_KEY: KEY_B }, s).map((k) => [k.label, k.service])).toEqual([[".env Serper", "serper"], ["Mine", "serper"]]);
  });
});
