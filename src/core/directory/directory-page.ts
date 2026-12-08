/**
 * Reads a university directory page: the people on it with their .edu email, name and title.
 *
 * A person is kept only when
 *  - the email is on the university's own domain (or a subdomain of it),
 *  - a name close to the email matches the email (doe, jdoe, jane.doe ...), and
 *  - nothing near it says it is a staff role (advisor, coordinator ...) rather than faculty.
 * Office addresses (info@, accounting@ ...) are never kept.
 */
import { emailMatchesName } from "../gates/entity.js";
import { safeDecode } from "../../lib/web/page.js";

export interface PagePerson { name: string; first: string; last: string; email: string; title: string }

const EMAIL = /[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}/gi;
const OFFICE = /^(info|admissions?|registrar|help|support|contact|office|dean|deans?office|webmaster|news|media|hr|jobs|careers|advising|advisor|department|dept|admin|library|it|noreply|no-reply|business|accounting|accountancy|finance|marketing|management|mis|isom|scm|analytics|grad|graduate|undergrad|mba|program|programs|events|alumni|chair)\b/;
const NOT_NAME = new Set([
  "Professor", "Associate", "Assistant", "Full", "Clinical", "Teaching", "Visiting", "Adjunct", "Senior", "Distinguished", "Research",
  "Lecturer", "Instructor", "Emeritus", "Emerita", "Chair", "Dean", "Director", "Department", "Dept", "School", "College", "University",
  "Office", "Email", "Phone", "Fax", "Room", "Hall", "Building", "Bio", "Profile", "View", "Contact", "Faculty", "Staff", "Directory",
  "Accounting", "Accountancy", "Finance", "Marketing", "Management", "Information", "Systems", "Supply", "Chain", "Operations", "Business",
  "Analytics", "Data", "Science", "Economics", "Of", "And", "The", "In", "For", "Ph", "PhD", "MBA", "CPA", "Dr", "Prof", "Mr", "Ms", "Mrs",
  "Program", "Programs", "Center", "Institute", "Read", "More", "Website", "Curriculum", "Vitae", "CV", "Home", "Page", "Next", "Previous",
]);
const FACULTY_TITLE = /\b((?:(?:Associate|Assistant|Full|Clinical|Teaching|Visiting|Adjunct|Senior|Distinguished|Research|Executive|Professional)[ \t]+)*(?:Professor|Lecturer|Instructor)(?:[ \t]+(?:of|in)[ \t]+[A-Z][A-Za-z&]+(?:[ \t]+(?:and[ \t]+|&[ \t]+)?[A-Z][A-Za-z&]+){0,3})?|Department Chair|Chair)\b/;
const STAFF_TITLE = /\b(Advisor|Adviser|Coordinator|Specialist|Administrative|Secretary|Receptionist|Manager|Analyst|Assistant to|Office Assistant|Program Assistant|Counselor|Recruiter|Technician)\b/;

/** Plain text of the page in reading order, with mailto addresses written in place. */
export function directoryText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<a\b[^>]*href=["']mailto:([^"'?]+)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, (_m, e: string) => ` ${safeDecode(e)} `)
    .replace(/<\/?(?:p|div|li|tr|td|th|h[1-6]|br|section|article|header|footer|dt|dd|ul|ol|table|span)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#64;|&commat;/gi, "@").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&apos;|&rsquo;/gi, "'")
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".")
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s*/g, "\n");
}

/** The email's domain is the university's domain or one of its subdomains (fisher.osu.edu for osu.edu). */
export function onDomain(email: string, domain: string): boolean {
  const d = email.split("@")[1] ?? "";
  return d === domain || d.endsWith(`.${domain}`);
}

/** Runs of name-like words ("Jane A. Doe") in a piece of text, nearest to the end last. */
function nameRuns(text: string): string[][] {
  const runs: string[][] = [];
  let cur: string[] = [];
  const flush = () => { if (cur.length >= 2 && cur.length <= 4) runs.push(cur); cur = []; };
  for (const raw of text.split(/[\s,;|:()]+/)) {
    const t = raw.replace(/['’]s$/, "").replace(/[.,]+$/, "");
    const initial = /^[A-Z]$/.test(t);
    const word = /^[A-Z][a-z]+(?:[-'’][A-Z]?[a-z]+)*$/.test(t) || /^(?:Mc|Mac|O')[A-Z][a-z]+$/.test(t);
    if (word && !NOT_NAME.has(t)) cur.push(t);
    else if (initial && cur.length > 0) cur.push(`${t}.`);
    else flush();
  }
  flush();
  return runs;
}

/** The name near an email that matches it, as [first, ...middle, last]. */
function nameFor(local: string, before: string, after: string): string[] | undefined {
  const fits = (run: string[]) => run.filter((w) => w.length > 2).length >= 2 && emailMatchesName(local, run[0]!, run[run.length - 1]!);
  const back = nameRuns(before).reverse().find(fits);
  if (back) return back;
  return nameRuns(after).find(fits);
}

/** The match of `re` nearest to position `at`; `index` is the distance. */
function nearest(re: RegExp, text: string, at: number): { index: number; text: string } | undefined {
  let best: { index: number; text: string } | undefined;
  for (const m of text.matchAll(new RegExp(re.source, "g"))) {
    const t = m[1] ?? m[0];
    const end = (m.index ?? 0) + m[0].length;
    const start = m.index ?? 0;
    const d = end <= at ? at - end : start >= at ? start - at : 0;
    if (!best || d < best.index) best = { index: d, text: t };
  }
  return best;
}

/** The faculty title nearest the email; "" when none. Undefined when a staff role is nearer than any faculty title. */
function titleFor(before: string, after: string): string | undefined {
  const head = before.slice(-160);
  const near = `${head} ${after.slice(0, 120)}`;
  const at = head.length;
  const fac = nearest(FACULTY_TITLE, near, at);
  const staff = nearest(STAFF_TITLE, near, at);
  if (staff && (!fac || staff.index < fac.index)) return undefined;
  return fac?.text.replace(/\s+/g, " ").trim() ?? "";
}

/** The faculty on one directory page. */
export function peopleOnPage(html: string, domain: string): PagePerson[] {
  const text = directoryText(html);
  const out = new Map<string, PagePerson>();
  for (const m of text.matchAll(EMAIL)) {
    const email = m[0].toLowerCase().replace(/\.+$/, "");
    if (out.has(email) || !onDomain(email, domain)) continue;
    const local = email.split("@")[0]!;
    if (OFFICE.test(local)) continue;
    const i = m.index ?? 0;
    const before = text.slice(Math.max(0, i - 300), i), after = text.slice(i + m[0].length, i + m[0].length + 200);
    const run = nameFor(local, before, after);
    if (!run) continue;
    const title = titleFor(before, after);
    if (title === undefined) continue;
    out.set(email, { name: run.join(" "), first: run[0]!, last: run[run.length - 1]!, email, title });
  }
  return [...out.values()];
}

/** The "next page" link of a listing, on the same site; undefined when there is none. */
export function nextPageUrl(html: string, pageUrl: string): string | undefined {
  const candidates = [
    /<a\b[^>]*rel=["']next["'][^>]*href=["']([^"']+)["']/i,
    /<a\b[^>]*href=["']([^"']+)["'][^>]*rel=["']next["']/i,
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*(?:<[^>]+>\s*)*(?:Next(?:\s+page)?|›|»|&rsaquo;|&raquo;)\s*(?:<[^>]+>\s*)*<\/a>/i,
    /<a\b[^>]*aria-label=["']Next[^"']*["'][^>]*href=["']([^"']+)["']/i,
    /<a\b[^>]*href=["']([^"']+)["'][^>]*aria-label=["']Next[^"']*["']/i,
  ];
  for (const re of candidates) {
    const m = re.exec(html);
    if (!m?.[1] || m[1].startsWith("#") || /^javascript:/i.test(m[1])) continue;
    try {
      const next = new URL(m[1].replace(/&amp;/g, "&"), pageUrl);
      if (next.host === new URL(pageUrl).host && next.href !== pageUrl) return next.href;
    } catch { /* bad link */ }
  }
  return undefined;
}

/** How likely a search result is the department's faculty list (higher is better); 0 = not on this site. */
export function directoryScore(link: string, title: string, domain: string, deptWords: string[]): number {
  let host: string;
  try { host = new URL(link).host.toLowerCase(); } catch { return 0; }
  if (host !== domain && !host.endsWith(`.${domain}`)) return 0;
  if (/\.(pdf|docx?|xlsx?|pptx?)(\?|$)/i.test(link)) return 0;
  const text = `${link} ${title}`.toLowerCase();
  let s = 1;
  if (/faculty|directory|people|our-team|staff/.test(text)) s += 2;
  if (deptWords.some((w) => text.includes(w))) s += 2;
  if (/news|event|calendar|story|blog|catalog|course|syllabus/.test(text)) s -= 2;
  return Math.max(0, s);
}
