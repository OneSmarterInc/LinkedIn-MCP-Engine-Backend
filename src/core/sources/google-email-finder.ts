import type { LeadRecord } from "../../config/schema.js";
import { logger } from "../../lib/logger.js";
import { SerpApiKeysUsedUpError, singleKeyClient, type FetchLike, type SerpClient } from "../../lib/serpapi/client.js";
import { fetchHtml, pageText } from "../../lib/web/page.js";
import { domainMatchesCompany, emailMatchesName } from "../gates/entity.js";

/**
 * Finds a faculty email on public web pages (university directories, faculty pages) through one SerpApi Google
 * search per person: "Jane Doe" "Ohio University" email. The email is read from the result text.
 *
 * An email is kept only when all of these hold, so a wrong person or a wrong school is not taken:
 *  - it is on an .edu domain,
 *  - its first part matches the person's name (doe, jdoe, jane.doe ...),
 *  - its domain matches the university name (miamioh.edu for Miami University), or the result that shows it
 *    names the university.
 * Office addresses (info@, admissions@ ...) are never kept.
 *
 * When the result text shows no email, the first few .edu pages in the results (faculty profile, directory)
 * are opened and read the same way, with the same rules. Opening pages is free; set EMAIL_PAGE_READS=0 to turn it off.
 *
 * Cost: one SerpApi search per person (free plan: 250 a month, shared with the faculty searches).
 */

export type GoogleOutcome = "found" | "none" | "error" | "used_up";

interface Organic { title?: string; snippet?: string; link?: string; rich_snippet?: unknown }

const EMAIL = /[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}/gi;
const OFFICE = /^(info|admissions?|registrar|help|support|contact|office|dean|webmaster|news|media|hr|jobs|careers|advising|department|dept|admin|library|it|noreply|no-reply)\b/;

function words(s: string): string[] {
  return s.toLowerCase().normalize("NFD").replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length >= 4 && !["university", "college", "state", "school", "institute", "business", "the"].includes(w));
}

/** The email's domain is this domain or one of its subdomains (fisher.osu.edu for osu.edu). */
function onDomain(emailDomain: string, domain: string): boolean {
  return emailDomain === domain || emailDomain.endsWith(`.${domain}`);
}

/**
 * The best email for this person in the search results, or undefined. Exported for tests.
 * With `domain` (the university's own web domain, known in directory runs) an email on that domain whose first part
 * matches the name is enough; without it the domain or the result text must match the university name.
 */
export function pickFacultyEmail(results: Organic[], first: string, last: string, university: string, domain?: string): string | undefined {
  const uniWords = words(university);
  const scored: Array<{ email: string; score: number }> = [];
  for (const r of results) {
    const text = [r.title, r.snippet, JSON.stringify(r.rich_snippet ?? "")].join(" ");
    const lower = text.toLowerCase();
    const namesUni = uniWords.some((w) => lower.includes(w));
    for (const raw of text.match(EMAIL) ?? []) {
      const email = raw.toLowerCase().replace(/\.+$/, "");
      const [local = "", emailDomain = ""] = email.split("@");
      if (!/\.edu$/.test(emailDomain) || OFFICE.test(local)) continue;
      if (!emailMatchesName(local, first, last)) continue;
      if (domain && !onDomain(emailDomain, domain)) continue;
      const domainOk = domain ? true : domainMatchesCompany(emailDomain, university) === "match";
      if (!domainOk && !namesUni) continue;
      scored.push({ email, score: (domainOk ? 2 : 0) + (namesUni ? 1 : 0) + (lower.includes(last.toLowerCase()) ? 1 : 0) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.email;
}

export { pageText };

export interface GoogleEmailOptions {
  /** The shared multi-key client (getSerpClient). Without it, apiKey is used alone. */
  client?: SerpClient;
  apiKey?: string;
  /** Used for page reads, and for SerpApi when no client is given (tests). */
  fetchFn?: typeof fetch;
  /** How many .edu result pages to open when the result text has no email. Default EMAIL_PAGE_READS or 3. */
  pageReads?: number;
  /** The university's web domain when known: the search stays on that site and emails must be on it. */
  domain?: string;
}

/** One Google search for this person. Never throws; the outcome says what happened. */
export async function googleEmailMatch(
  lead: LeadRecord,
  opts: GoogleEmailOptions,
): Promise<{ email?: string; outcome: GoogleOutcome }> {
  const name = `${lead.first_name} ${lead.last_name}`.trim();
  if (!lead.last_name || !lead.company_name) return { outcome: "none" };
  const d = opts.domain?.trim().toLowerCase();
  // On the university's own site the name alone finds the profile or directory page; elsewhere add the school.
  const q = d ? `"${name}" site:${d}` : `"${name}" "${lead.company_name}" email`;
  const client = opts.client ?? singleKeyClient(opts.apiKey ?? "", opts.fetchFn as unknown as FetchLike | undefined);
  try {
    const { ok, status, body } = await client.search({ engine: "google", q, num: "10", hl: "en", gl: "us" });
    if (/hasn't returned any results/i.test(body.error ?? "")) return { outcome: "none" };
    if (!ok) {
      logger.warn({ lead_id: lead.lead_id, status, err: body.error }, "google email search failed");
      return { outcome: "error" };
    }
    const results = (body.organic_results ?? []) as Organic[];
    const email = pickFacultyEmail(results, lead.first_name, lead.last_name, lead.company_name, d);
    if (email) return { email, outcome: "found" };
    const reads = opts.pageReads ?? Number(process.env.EMAIL_PAGE_READS ?? 3);
    const pages = results.filter((r) => r.link && /^https?:\/\/[^/]*\.edu(\/|$)/i.test(r.link) && (!d || onDomain(hostOf(r.link), d))).slice(0, Math.max(0, reads));
    for (const r of pages) {
      const text = pageText(await fetchHtml(r.link!, { fetchFn: opts.fetchFn }));
      if (!text) continue;
      const fromPage = pickFacultyEmail([{ title: r.title, snippet: text }], lead.first_name, lead.last_name, lead.company_name, d);
      if (fromPage) return { email: fromPage, outcome: "found" };
    }
    return { outcome: "none" };
  } catch (err) {
    if (err instanceof SerpApiKeysUsedUpError) return { outcome: "used_up" };
    logger.warn({ lead_id: lead.lead_id, err: (err as Error).message }, "google email search error");
    return { outcome: "error" };
  }
}

function hostOf(url: string): string {
  try { return new URL(url).host.toLowerCase(); } catch { return ""; }
}
