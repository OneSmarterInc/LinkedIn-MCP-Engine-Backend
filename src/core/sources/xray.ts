import pLimit from "p-limit";
import type { CampaignConfig, LeadRecord } from "../../config/schema.js";
import { logger } from "../../lib/logger.js";
import type { PeopleQuery, PersonHit, SearchProvider } from "../../lib/search/provider.js";
import type { EmailFinder } from "./email-finder.js";
import { normalizeLinkedinUrl, splitFullName, stableId, type SkippedRow, type SourceResult } from "./types.js";

/** Keywords that say where people work, not what they teach: kept as the OR part of a subject search. */
const PLACE_WORDS = /^(university|college|community college|school|institute|academia|higher education)$/i;

/**
 * Subject search (verify --by-subject): one query per subject x location, using the first title. The subjects are
 * the campaign's Keywords that are not place words; the place words (University, College) stay in every query.
 * Subjects take turns (subject 1 in each state, then subject 2 ...), so a capped run still covers every subject.
 */
export function buildSubjectQueries(cfg: CampaignConfig): PeopleQuery[] {
  const subjects = cfg.industry_keywords.filter((k) => !PLACE_WORDS.test(k.trim()));
  const places = cfg.industry_keywords.filter((k) => PLACE_WORDS.test(k.trim()));
  const title = cfg.decision_maker_titles[0] ?? "Professor";
  const queries: PeopleQuery[] = [];
  for (const location of cfg.target_geography) {
    for (const subject of subjects) {
      queries.push({ title, location, keywords: places.length ? places : ["University", "College"], subject });
    }
  }
  return queries;
}

/** One query per title x location, in campaign order. */
export function buildQueries(cfg: CampaignConfig): PeopleQuery[] {
  const queries: PeopleQuery[] = [];
  for (const title of cfg.decision_maker_titles) {
    for (const location of cfg.target_geography) {
      queries.push({ title, location, keywords: cfg.industry_keywords, signal: cfg.signal_query });
    }
  }
  return queries;
}

/**
 * gemini_xray: finds people through a SearchProvider (fixture or live Gemini),
 * keeps only real LinkedIn profile URLs, removes duplicates, then asks the EmailFinder for an email.
 */
export async function sourceFromSearch(
  cfg: CampaignConfig,
  limit: number,
  search: SearchProvider,
  emailFinder: EmailFinder,
  opts: { bySubject?: boolean; seenBefore?: Set<string>; queryLog?: Map<string, number> } = {},
): Promise<SourceResult> {
  const leads: LeadRecord[] = [];
  const skipped: SkippedRow[] = [];
  const seen = new Set<string>();
  let hitNo = 0;

  // A campaign with 6 titles and 5 states is 30 searches. Cap how many run, and run them side by side,
  // so sourcing finishes in about a minute instead of five. Title order is kept: the first titles get searched first.
  const maxQueries = Number(process.env.XRAY_MAX_QUERIES ?? (opts.bySubject ? 40 : 8));
  // Earlier finds are named in each search (the newest 60), so Gemini looks past them and returns new people.
  const exclude = opts.seenBefore?.size ? [...opts.seenBefore].slice(-60) : undefined;
  // A search done before reads its next result page; one that ran out of results is not run again.
  const log = opts.queryLog;
  const keyOf = (q: PeopleQuery) => [q.title, q.location, q.subject ?? q.keywords.join(",")].join("|").toLowerCase();
  const queries = (opts.bySubject ? buildSubjectQueries(cfg) : buildQueries(cfg))
    .filter((q) => (log?.get(keyOf(q)) ?? 0) >= 0)
    .slice(0, maxQueries)
    .map((q) => ({ ...q, ...(exclude ? { exclude } : {}), ...(log ? { page: log.get(keyOf(q)) ?? 0 } : {}) }));
  const want = Math.min(10, limit);
  const limitSearches = pLimit(Number(process.env.XRAY_SEARCH_CONCURRENCY ?? 3));
  let failedSearches = 0;
  const results = await Promise.all(queries.map((q) => limitSearches(async () => {
    let hits: PersonHit[];
    try {
      hits = await search.findPeople(q, want);
    } catch (err) {
      // A setup problem (no key, searches used up) stops the run. Anything else (a timeout) skips this one search:
      // the other searches' people are kept, and this search runs again next time (its page is not moved on).
      if ((err as Error).name === "SerpApiSetupError" || /SERPAPI_KEY|used up|GEMINI_API_KEY/.test((err as Error).message)) throw err;
      logger.warn({ provider: search.name, location: q.location, subject: q.subject, err: (err as Error).message }, "search failed, skipped this time");
      failedSearches += 1;
      return [];
    }
    if (log) {
      // Google gives about 10 pages for a query; fewer than a full page means the end.
      const next = (q.page ?? 0) + 1;
      // A paging provider (serpapi) is done when a page comes back short; Gemini returns fewer at will, so only 0 ends it.
      const short = search.name === "serpapi" ? hits.length < want : hits.length === 0;
      log.set(keyOf(q), short || next >= Number(process.env.XRAY_MAX_PAGES ?? 10) ? -1 : next);
    }
    logger.info({ provider: search.name, title: q.title, location: q.location, ...(q.subject ? { subject: q.subject } : {}), hits: hits.length }, "search");
    return hits;
  })));

  for (const [qi, hits] of results.entries()) {
    const subject = queries[qi]?.subject;
    if (leads.length >= limit) break;
    for (const h of hits) {
      hitNo += 1;
      if (leads.length >= limit) break;

      const url = normalizeLinkedinUrl(h.linkedin_url);
      if (!url) { skipped.push({ row: hitNo, reason: "INVALID_LINKEDIN_URL", detail: h.linkedin_url }); continue; }
      if (seen.has(url)) { skipped.push({ row: hitNo, reason: "DUPLICATE_PROFILE", detail: url }); continue; }
      seen.add(url);
      // Found by an earlier run of this campaign: skipped before the email lookup, so no credit is spent twice.
      if (opts.seenBefore?.has(url)) { skipped.push({ row: hitNo, reason: "FOUND_IN_EARLIER_RUN", detail: url }); continue; }

      const { first, last } = splitFullName(h.full_name);
      if (!first || !last) { skipped.push({ row: hitNo, reason: "MISSING_NAME", detail: h.full_name }); continue; }
      if (!h.company_name.trim()) { skipped.push({ row: hitNo, reason: "MISSING_COMPANY" }); continue; }

      const lead: LeadRecord = {
        lead_id: stableId("li", url),
        first_name: first,
        last_name: last,
        title: h.title,
        company_name: h.company_name,
        company_domain: h.company_domain ?? undefined,
        location: h.location,
        linkedin_url: url,
        email: h.email ?? undefined,
        source: "gemini_xray",
        ...(subject ? { subject } : {}),
      };
      leads.push(lead);
    }
  }

  // Email lookups are the slow part (Seamless polls per person). Run them side by side, not one after another,
  // so 10 leads take about as long as 2. Order of `leads` is preserved.
  const limitFinders = pLimit(Number(process.env.EMAIL_FINDER_CONCURRENCY ?? 5));
  await Promise.all(leads.map((lead) => limitFinders(async () => { Object.assign(lead, await emailFinder.find(lead)); })));

  const failedLookups = leads.filter((l) => l.email_lookup === "failed").length;
  if (failedLookups) {
    logger.warn({ failed: failedLookups }, `The email lookup failed for ${failedLookups} of ${leads.length} people (Seamless credits used up, wrong key, or Seamless down). They are marked "email lookup failed" in the Excel file: run retry-emails on it later.`);
  }
  if (failedSearches) logger.warn({ failed: failedSearches }, `${failedSearches} search(es) failed this time (timeout); they run again on the next run`);
  return { provider: `gemini_xray/${search.name}`, leads, skipped };
}
