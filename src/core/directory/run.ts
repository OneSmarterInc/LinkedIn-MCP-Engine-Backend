/**
 * Faculty from university department pages, with LinkedIn as the fallback. One run:
 *
 *   for each university in the chosen states x each department, skipping those finished before:
 *     1. one SerpApi search finds the department's faculty page on the university's own site;
 *        the page (and up to DIR_MAX_PAGES "next" pages) is read for free: names, titles, .edu emails
 *     2. fewer than DIR_MIN_EMAILS people: one LinkedIn search for professors of that subject at that university,
 *        then one Google search per person for the email (DIR_LINKEDIN_EMAILS at most)
 *     3. the people go into the Excel file at once, then the department is marked finished
 *
 * Every stop (all keys used up, search or time limit, Ctrl+C, repeated errors) saves what was found first.
 * A department cut off half way keeps the people it found but is not marked finished: the next run redoes it,
 * and people already in the file are not added or paid for again.
 */
import pLimit from "p-limit";
import { logger } from "../../lib/logger.js";
import { SerpApiKeysUsedUpError, type SerpClient } from "../../lib/serpapi/client.js";
import { hitsFromResults, type Organic } from "../../lib/search/serpapi.js";
import { fetchHtml, htmlTitle } from "../../lib/web/page.js";
import { guessCollege } from "../college.js";
import { LeadBook } from "../lead-book.js";
import { blankRow, FileBusyError, type LeadRow } from "../leads-xlsx.js";
import { googleEmailMatch } from "../sources/google-email-finder.js";
import type { Department } from "./departments.js";
import { directoryScore, nextPageUrl, peopleOnPage, type PagePerson } from "./directory-page.js";
import { deptKey, directoryPaths, DirectoryMemory, logDepartment, writeProgress, type HowFound, type Progress, type StopReason } from "./run-state.js";
import { loadUniversities, searchName, type University } from "./universities.js";
import { correctedSubjects, pageIsForDepartment, subjectFor, subjectFromTitle } from "./subjects.js";
import { keepFromBigPage, notBusinessReason, UNIVERSITY_WIDE } from "./business-filter.js";
import { moveNotBusiness, notBusinessPath, readNotBusiness } from "./not-business-file.js";

export interface DirectoryOptions {
  states: string[];
  departments: Department[];
  xlsxPath: string;
  outDir?: string;
  client: SerpClient;
  /** Searches this run may use; 0 = no limit (until keys run out). */
  maxSearches: number;
  /** Minutes this run may take; 0 = no limit. */
  maxMinutes: number;
  minEmails: number;
  pageTimeoutMs: number;
  maxPages: number;
  /** Result pages tried per department search. */
  candidatePages: number;
  linkedin: boolean;
  linkedinEmails: number;
  concurrency: number;
  universities?: University[];
  fetchFn?: typeof fetch;
  /** Set by Ctrl+C: finish saving, then stop. */
  shouldStop?: () => boolean;
  onEvent?: (line: string) => void;
}

class StopRun extends Error {
  constructor(readonly reason: StopReason, message: string) { super(message); }
}

const STOP_TEXT: Record<StopReason, string> = {
  done: "All departments in these states are finished.",
  search_limit: "Search limit for this run reached. Run the same command again to continue.",
  time_limit: "Time limit for this run reached. Run the same command again to continue.",
  keys_used_up: "All SerpApi keys are used up.",
  stopped_by_you: "Stopped (Ctrl+C). Everything found so far is saved.",
  error: "Stopped after repeated errors. Everything found so far is saved.",
};

function uniWords(name: string): string[] {
  return name.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/)
    .filter((w) => w.length >= 4 && !["university", "college", "state", "the", "institute", "school"].includes(w));
}

const FACULTY = /\b(professor|lecturer|instructor|faculty|chair|dean)\b/i;

/**
 * A LinkedIn hit worth keeping for this department: a teaching title, and when the title names a field
 * ("Professor of Physics"), a field of this department.
 */
export function fitsDepartment(title: string, d: Department): boolean {
  if (!FACULTY.test(title)) return false;
  const field = /\b(?:professor|lecturer|instructor)\s+(?:of|in)\s+([a-z ,&]+)/i.exec(title)?.[1]?.toLowerCase();
  return !field || d.fields.some((f) => field.includes(f));
}

/** The university as shown in the Excel file: without IPEDS's "-Main Campus". */
const shownName = (name: string) => name.replace(/\s*-\s*main campus$/i, "").trim();

function deptWords(d: Department): string[] {
  return d.query.toLowerCase().split(/\s+/).filter((w) => w.length >= 4 && !["faculty", "directory", "department"].includes(w));
}

interface DeptResult {
  rows: LeadRow[]; how: HowFound; searches: number; key: string; note: string;
  /** The page was the whole business college's faculty list: it covers the university's other departments too. */
  collegeWide: boolean;
}

type Found = Map<string, PagePerson & { pageTitle: string; pageUrl: string }>;

/** At least this many people, mostly from pages that are not about the department: a whole-college list. */
const COLLEGE_WIDE = 20;

export async function runDirectory(o: DirectoryOptions): Promise<Progress> {
  const paths = directoryPaths(o.outDir);
  const say = o.onEvent ?? ((l: string) => logger.info(l));
  const started = Date.now();
  const unis = (o.universities ?? loadUniversities()).filter((u) => o.states.includes(u.state));
  const memory = await DirectoryMemory.load(paths.memory);
  const book = await LeadBook.open(o.xlsxPath, paths.pending);
  const today = new Date().toISOString().slice(0, 10);

  // Rows from earlier directory runs: the subject from each person's own title, or "college list" (see subjects.ts).
  const relabelled = book.relabelAll(correctedSubjects);
  if (relabelled) say(`Subject corrected from the title for ${relabelled} people already in the file.`);
  // People moved to the not-business file earlier are known, so they are never added back.
  book.remember(await readNotBusiness(o.xlsxPath));
  try {
    const moved = await moveNotBusiness(book, o.xlsxPath);
    if (moved) say(`${moved} people who are not business faculty moved to ${notBusinessPath(o.xlsxPath)}.`);
  } catch (err) {
    if (!(err instanceof FileBusyError)) throw err;
    say(`${notBusinessPath(o.xlsxPath)} is open in Excel, so the not-business clean-up waits for the next run.`);
  }
  if (book.unsavedCount) await book.save();

  const work = unis.flatMap((u) => o.departments.map((d) => ({ u, d, key: deptKey(u.domain, d.key) })));
  const coverage = Object.fromEntries(o.states.map((state) => [state, { total: 0, completed: 0 }]));
  for (const { u, key } of work) {
    const state = coverage[u.state]!;
    state.total += 1;
    if (memory.isDone(key)) state.completed += 1;
  }
  const progress: Progress = {
    coverage,
    started_at: new Date().toISOString(), updated_at: "", states: o.states, departments_total: work.length,
    departments_done_before: work.filter((w) => memory.isDone(w.key)).length, departments_done_now: 0, people_added: 0, emails_added: 0,
    searches_used: 0, pages_way: 0, linkedin_way: 0, nothing_found: 0, excel_total: book.size, pending_in_file: 0,
  };
  if (!unis.length) {
    progress.stopped = "done";
    progress.message = `No universities for ${o.states.join(", ")}. Run "universities --download" or add them to data/universities.csv.`;
    await writeProgress(paths.progress, progress);
    return progress;
  }

  // ---- budget: every search is reserved first, so parallel work never goes over the limit ----
  let reserved = 0;
  let stop: StopRun | undefined;
  const halt = (s: StopRun) => { stop ??= s; throw stop; };
  const check = () => {
    if (stop) throw stop;
    if (o.shouldStop?.()) halt(new StopRun("stopped_by_you", STOP_TEXT.stopped_by_you));
    if (o.maxMinutes > 0 && Date.now() - started > o.maxMinutes * 60_000) halt(new StopRun("time_limit", STOP_TEXT.time_limit));
    if (o.maxSearches > 0 && reserved >= o.maxSearches) halt(new StopRun("search_limit", STOP_TEXT.search_limit));
  };
  const search = async (params: Record<string, string>, count: { n: number; key: string }) => {
    check();
    reserved += 1; count.n += 1;
    try {
      const r = await o.client.search(params);
      count.key = r.keyLabel;
      return r;
    } catch (err) {
      if (err instanceof SerpApiKeysUsedUpError) halt(new StopRun("keys_used_up", err.message));
      throw err;
    }
  };

  // ---- saving: one at a time ----
  let saving: Promise<unknown> = Promise.resolve();
  const persist = (fn: () => Promise<void>) => { const p = saving.then(fn); saving = p.catch(() => undefined); return p; };
  const saveRows = (rows: LeadRow[]) => persist(async () => {
    const added = book.add(rows);
    progress.people_added += added.length;
    progress.emails_added += added.filter((r) => r.email).length;
    const s = await book.save();
    progress.excel_total = book.size;
    progress.pending_in_file = s.pending;
    if (!s.saved) say(`Excel file is open, so ${s.pending} people wait in ${paths.pending}; they go into the Excel file at the next save. Close Excel.`);
  });

  const row = (u: University, d: Department, p: { name: string; title: string; email: string; linkedin?: string }, how: "page" | "linkedin", subject: string, pageTitle = ""): LeadRow => {
    const c = guessCollege(shownName(u.name), [p.title, pageTitle].filter(Boolean).join(" | "), subject);
    return {
      ...blankRow(), subject, name: p.name, title: p.title, org: shownName(u.name), college: c.college, collegeSource: c.source,
      location: u.state, email: p.email, emailFrom: p.email ? (how === "page" ? "page" : "google") : "", howFound: how,
      linkedin: p.linkedin ?? "", check: p.email ? "found (not checked)" : "no email found", foundOn: today,
    };
  };

  // ---- reading pages (free; no search) ----
  const readCandidates = async (u: University, results: Organic[], words: string[], into: Found, notes: string[], enough: number) => {
    const candidates = results
      .map((x) => ({ link: x.link ?? "", title: x.title ?? "", score: directoryScore(x.link ?? "", x.title ?? "", u.domain, words) }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, o.candidatePages);
    for (const c of candidates) {
      let url: string | undefined = c.link;
      for (let page = 0; url && page < o.maxPages; page++) {
        if (o.shouldStop?.()) return;
        const html = await fetchHtml(url, { fetchFn: o.fetchFn, timeoutMs: o.pageTimeoutMs });
        if (!html) { notes.push(`page not readable: ${url}`); break; }
        const title = htmlTitle(html);
        const pageUrl = url;
        for (const p of peopleOnPage(html, u.domain)) if (!into.has(p.email)) into.set(p.email, { ...p, pageTitle: title, pageUrl });
        url = nextPageUrl(html, url);
      }
      if (into.size >= enough) return; // plenty: no need to open more results
    }
  };

  // ---- one department ----
  const department = async (u: University, d: Department, partial: LeadRow[]): Promise<DeptResult> => {
    const count = { n: 0, key: "" };
    const notes: string[] = [];
    const found: Found = new Map();

    // 1. the department's page on the university's own site
    const r = await search({ engine: "google", q: `site:${u.domain} ${d.query}`, num: "10", hl: "en", gl: "us" }, count);
    await readCandidates(u, (r.body.organic_results ?? []) as Organic[], deptWords(d), found, notes, o.minEmails * 4);

    // 2. still too few: the business college's faculty and staff directory on the same site (web, not LinkedIn)
    if (found.size < o.minEmails) {
      notes.push(found.size ? `department page gave ${found.size}` : "no department page");
      const r2 = await search({ engine: "google", q: `site:${u.domain} business faculty staff directory email`, num: "10", hl: "en", gl: "us" }, count);
      await readCandidates(u, (r2.body.organic_results ?? []) as Organic[], ["business", "faculty", "directory", ...deptWords(d)], found, notes, o.minEmails * 4);
    }

    // A university-wide list keeps only people whose title names a business subject; other schools are left out.
    const universityWide = found.size > UNIVERSITY_WIDE;
    const people = [...found.values()].filter((p) => keepFromBigPage(p, found.size));
    const pageRows = people
      .map((p) => row(u, d, p, "page", subjectFor(p.title, d, p.pageUrl, p.pageTitle), p.pageTitle))
      .filter((x) => !notBusinessReason(x));
    if (found.size > pageRows.length) notes.push(`${found.size - pageRows.length} not business left out${universityWide ? " (university-wide page)" : ""}`);
    partial.push(...pageRows);
    const collegeWide = !universityWide && people.length >= COLLEGE_WIDE && people.filter((p) => !pageIsForDepartment(p.pageUrl, p.pageTitle, d)).length * 2 >= people.length;
    if (pageRows.length >= o.minEmails || !o.linkedin) {
      return { rows: pageRows, how: pageRows.length ? "page" : "nothing", searches: count.n, key: count.key, note: notes.join("; "), collegeWide };
    }

    // 3. last resort, LinkedIn: professors of this subject at this university, then one web search each for the email
    notes.push(pageRows.length ? `web gave ${pageRows.length}, below ${o.minEmails}` : "nothing on the university site");
    const name = searchName(u.name);
    const lr = await search({ engine: "google", q: `site:linkedin.com/in/ ("Professor" OR "Lecturer") "${d.linkedin}" "${name}"`, num: "10", hl: "en", gl: "us" }, count);
    const uw = uniWords(name);
    const hits = hitsFromResults((lr.body.organic_results ?? []) as Organic[], { title: "Professor", location: u.state })
      .filter((h) => { const t = `${h.company_name} ${h.title}`.toLowerCase(); return uw.length === 0 || uw.some((w) => t.includes(w)); })
      .filter((h) => fitsDepartment(h.title, d));
    const liRows: LeadRow[] = [];
    let lookups = 0;
    for (const h of hits) {
      const parts = h.full_name.split(/\s+/).filter(Boolean);
      if (parts.length < 2) continue;
      if (book.has({ linkedin: h.linkedin_url ?? "" }) || book.has({ name: h.full_name, org: shownName(u.name) })) continue;
      let email = "";
      if (lookups < o.linkedinEmails) {
        check(); reserved += 1; count.n += 1; lookups += 1;
        const g = await googleEmailMatch(
          { lead_id: h.linkedin_url ?? h.full_name, first_name: parts[0]!, last_name: parts[parts.length - 1]!, title: h.title, company_name: name, location: u.state, source: "gemini_xray" },
          { client: o.client, fetchFn: o.fetchFn, domain: u.domain },
        );
        if (g.outcome === "used_up") halt(new StopRun("keys_used_up", STOP_TEXT.keys_used_up));
        if (g.email && !book.has({ email: g.email })) email = g.email;
      }
      // The LinkedIn search was for this subject, so it is the subject unless the title names another one.
      const lrow = row(u, d, { name: h.full_name, title: h.title, email, linkedin: h.linkedin_url ?? "" }, "linkedin", subjectFromTitle(h.title) ?? d.subject);
      if (notBusinessReason(lrow)) continue;
      liRows.push(lrow); partial.push(lrow);
    }
    const rows = [...pageRows, ...liRows];
    return { rows, how: liRows.length ? "linkedin" : pageRows.length ? "page" : "nothing", searches: count.n, key: count.key, note: notes.join("; "), collegeWide: false };
  };

  // ---- the run ----
  let errorsInARow = 0;
  const limit = pLimit(Math.max(1, o.concurrency));
  const todo = work.filter((w) => !memory.isDone(w.key));
  await writeProgress(paths.progress, progress);
  say(`${unis.length} universities x ${o.departments.length} departments = ${work.length}; ${progress.departments_done_before} finished before, ${todo.length} to do.`);

  const finish = async (u: University, d: Department, key: string, res: DeptResult) => {
    await saveRows(res.rows);
    const emails = res.rows.filter((x) => x.email).length;
    await persist(() => memory.markDone(key, { at: new Date().toISOString(), how: res.how, people: res.rows.length, emails, searches: res.searches }));
    progress.departments_done_now += 1;
    coverage[u.state]!.completed += 1;
    progress.searches_used = reserved;
    if (res.how === "page" || res.how === "college-list") progress.pages_way += 1; else if (res.how === "linkedin") progress.linkedin_way += 1; else progress.nothing_found += 1;
    await logDepartment(paths.log, { state: u.state, university: u.name, domain: u.domain, department: d.label, how: res.how, people: res.rows.length, emails, searches: res.searches, key: res.key, note: res.note });
    say(`${u.state} · ${u.name} · ${d.label}: ${res.how === "nothing" ? "nothing found" : res.how === "college-list" ? "covered by the college list above" : `${res.how}${res.collegeWide ? " (whole college list)" : ""}, ${res.rows.length} people (${emails} with email)`} · ${res.searches} searches`);
  };

  // One university at a time per worker, its departments in order: when one department's page turns out to be the
  // whole business college's list, the university's other departments are covered by it and cost no search.
  const byUni = new Map<string, Array<{ u: University; d: Department; key: string }>>();
  for (const w of todo) byUni.set(w.u.domain, [...(byUni.get(w.u.domain) ?? []), w]);

  const workers = await Promise.allSettled([...byUni.values()].map((items) => limit(async () => {
    let covered = false;
    for (const { u, d, key } of items) {
      if (stop) return;
      progress.current = `${u.state} · ${u.name} · ${d.label}`;
      if (covered) {
        await finish(u, d, key, { rows: [], how: "college-list", searches: 0, key: "", note: "covered by the whole-college list", collegeWide: true });
        continue;
      }
      const partial: LeadRow[] = [];
      try {
        const res = await department(u, d, partial);
        await finish(u, d, key, res);
        covered = res.collegeWide;
        errorsInARow = 0;
      } catch (err) {
        if (partial.length) await saveRows(partial); // keep what was found, do not mark finished
        if (err instanceof StopRun) return;
        errorsInARow += 1;
        progress.last_error = `${u.name} · ${d.label}: ${(err as Error).message}`;
        await logDepartment(paths.log, { state: u.state, university: u.name, domain: u.domain, department: d.label, how: "error", people: partial.length, emails: partial.filter((x) => x.email).length, searches: 0, key: "", note: (err as Error).message });
        say(`${u.state} · ${u.name} · ${d.label}: error (${(err as Error).message}); it runs again next time.`);
        if (errorsInARow >= 5) stop ??= new StopRun("error", STOP_TEXT.error);
      } finally {
        progress.searches_used = reserved;
        await persist(() => writeProgress(paths.progress, progress));
      }
    }
  })));

  await saving;
  for (const worker of workers) {
    if (worker.status === "rejected") throw worker.reason;
  }
  progress.current = undefined;
  progress.searches_used = reserved;
  const left = work.filter((w) => !memory.isDone(w.key)).length;
  progress.stopped = stop?.reason ?? (left ? "error" : "done");
  progress.message = stop?.message ?? (left ? `This pass is over; ${left} departments had errors and run again next time.` : STOP_TEXT.done);
  await writeProgress(paths.progress, progress);
  return progress;
}
