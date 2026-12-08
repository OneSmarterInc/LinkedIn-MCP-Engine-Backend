import { logger } from "../logger.js";
import { SerpApiKeysUsedUpError, singleKeyClient, type FetchLike, type SerpClient } from "../serpapi/client.js";
import { buildXrayQuery } from "./gemini.js";
import type { PeopleQuery, PersonHit, SearchProvider } from "./provider.js";

/**
 * LinkedIn X-ray through SerpApi's Google search (no Gemini): the same Google query, and the name, title and
 * organization are read from each result line ("Jane Doe - Associate Professor of Accounting - Ohio University | LinkedIn").
 * query.page asks for the next 10 results, so a repeat run reads new results instead of the same first page.
 *
 * Free plan: 250 searches a month (serpapi.com). One search = one subject in one state, one page.
 */
export type { FetchLike };

export interface Organic { title?: string; link?: string; snippet?: string; rich_snippet?: unknown }

export class SerpApiSetupError extends Error { override name = "SerpApiSetupError"; }

const ORG_WORDS = /\b(university|college|institute|school|academy)\b/i;

/** "Jane Doe - Associate Professor of Accounting - Ohio University | LinkedIn" -> parts. */
export function parseResultTitle(raw: string): { name: string; title: string; org: string } {
  const t = raw.replace(/\s*[|·]\s*LinkedIn.*$/i, "").replace(/\s*-\s*LinkedIn.*$/i, "").trim();
  const parts = t.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  const name = (parts[0] ?? "").replace(/,?\s+(ph\.?d\.?|mba|cpa|dba|cscp|pmp)\b.*$/i, "").trim();
  if (parts.length >= 3) return { name, title: parts[1]!, org: parts.slice(2).join(" - ") };
  if (parts.length === 2) return ORG_WORDS.test(parts[1]!) && !/professor|lecturer|instructor/i.test(parts[1]!)
    ? { name, title: "", org: parts[1]! } : { name, title: parts[1]!, org: "" };
  return { name, title: "", org: "" };
}

/** The organization from the snippet when the title line has none ("Experience: Ohio University", "at Ohio University"). */
export function orgFromSnippet(snippet = ""): string {
  const exp = /Experience:\s*([^·|.]+?)(?:\s*[·|.]|$)/i.exec(snippet);
  if (exp && ORG_WORDS.test(exp[1]!)) return exp[1]!.trim();
  const at = /\b(?:at|@)\s+((?:The\s+)?[A-Z][\w.&' ]*?(?:University|College|Institute)(?: of [A-Z][\w.&' ]+?)?)(?=[,.;·|]|\s{2}|$)/.exec(snippet);
  return at ? at[1]!.trim() : "";
}

export class SerpApiSearchProvider implements SearchProvider {
  readonly name = "serpapi";
  private readonly client: SerpClient;

  /** A key (tests, one-off use) or the shared multi-key client (getSerpClient). */
  constructor(keyOrClient: string | SerpClient, fetchFn?: FetchLike) {
    if (typeof keyOrClient === "string") {
      if (!keyOrClient.trim()) throw new SerpApiSetupError("SEARCH_PROVIDER=serpapi but SERPAPI_KEY is empty (free key at serpapi.com/manage-api-key).");
      this.client = singleKeyClient(keyOrClient, fetchFn);
    } else {
      this.client = keyOrClient;
    }
  }

  /** One retry after a timeout or a dropped connection; SerpApi sometimes answers slowly. Key problems are not retried. */
  async findPeople(query: PeopleQuery, limit: number): Promise<PersonHit[]> {
    try {
      return await this.once(query, limit);
    } catch (err) {
      if (err instanceof SerpApiSetupError || err instanceof SerpApiKeysUsedUpError) throw err;
      logger.warn({ err: (err as Error).message, location: query.location, subject: query.subject }, "serpapi search failed, trying once more");
      return await this.once(query, limit);
    }
  }

  private async once(query: PeopleQuery, limit: number): Promise<PersonHit[]> {
    const q = buildXrayQuery(query);
    const { ok, status, body } = await this.client.search({ engine: "google", q, num: String(Math.min(10, Math.max(1, limit))), start: String((query.page ?? 0) * 10), hl: "en", gl: "us" });
    if (!ok) {
      if (/hasn't returned any results/i.test(body.error ?? "")) return [];
      logger.warn({ status, err: body.error }, "serpapi search failed");
      return [];
    }
    return hitsFromResults((body.organic_results ?? []) as Organic[], query);
  }
}

/** LinkedIn profiles in Google results. */
export function hitsFromResults(results: Organic[], query: Pick<PeopleQuery, "title" | "location">): PersonHit[] {
  const hits: PersonHit[] = [];
  for (const r of results) {
    if (!r.link || !/linkedin\.com\/in\//i.test(r.link)) continue;
    const p = parseResultTitle(r.title ?? "");
    const org = p.org || orgFromSnippet(r.snippet);
    if (!p.name) continue;
    hits.push({ full_name: p.name, title: p.title || (/professor|lecturer|instructor/i.exec(r.snippet ?? "") ? query.title : ""), company_name: org, location: query.location, linkedin_url: r.link });
  }
  return hits;
}
