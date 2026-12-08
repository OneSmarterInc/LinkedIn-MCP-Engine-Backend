import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import ExcelJS from "exceljs";
import { guessCollege } from "./college.js";
import type { LeadRecord } from "../config/schema.js";
import type { RunReport } from "./pipeline.js";
import type { EmailFinder } from "./sources/email-finder.js";

/** One person in the lead list; every column is text. */
export type LeadRow = Record<(typeof COLUMNS)[number]["key"], string>;
type Row = LeadRow;

const COLUMNS = [
  { header: "Subject", key: "subject", width: 28 },
  { header: "Name", key: "name", width: 26 },
  { header: "Title", key: "title", width: 40 },
  { header: "University", key: "org", width: 36 },
  { header: "College / School", key: "college", width: 44 },
  { header: "College source", key: "collegeSource", width: 32 },
  { header: "Location", key: "location", width: 24 },
  { header: "Email", key: "email", width: 34 },
  { header: "Email from", key: "emailFrom", width: 14 },
  { header: "How found", key: "howFound", width: 12 },
  { header: "LinkedIn", key: "linkedin", width: 44 },
  { header: "Email check", key: "check", width: 26 },
  { header: "Found on", key: "foundOn", width: 12 },
] as const;

/** Same person whatever the link style: lower case, no query, no trailing slash, any LinkedIn host. */
export function profileKey(url: string): string {
  return url.trim().toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^https?:\/\/[a-z.]*linkedin\.com/, "linkedin.com");
}
const STATE_CODES: Record<string, string> = {
  "alabama": "AL",
  "alaska": "AK",
  "arizona": "AZ",
  "arkansas": "AR",
  "california": "CA",
  "colorado": "CO",
  "connecticut": "CT",
  "delaware": "DE",
  "district of columbia": "DC",
  "florida": "FL",
  "georgia": "GA",
  "hawaii": "HI",
  "idaho": "ID",
  "illinois": "IL",
  "indiana": "IN",
  "iowa": "IA",
  "kansas": "KS",
  "kentucky": "KY",
  "louisiana": "LA",
  "maine": "ME",
  "maryland": "MD",
  "massachusetts": "MA",
  "michigan": "MI",
  "minnesota": "MN",
  "mississippi": "MS",
  "missouri": "MO",
  "montana": "MT",
  "nebraska": "NE",
  "nevada": "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  "ohio": "OH",
  "oklahoma": "OK",
  "oregon": "OR",
  "pennsylvania": "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  "tennessee": "TN",
  "texas": "TX",
  "utah": "UT",
  "vermont": "VT",
  "virginia": "VA",
  "washington": "WA",
  "west virginia": "WV",
  "wisconsin": "WI",
  "wyoming": "WY",
};

/** "Ohio" or "Kent, Ohio" -> "OH", so one column holds one kind of value; anything else stays as it is. */
export function stateCode(location: string): string {
  const t = location.trim();
  if (/^[A-Z]{2}$/.test(t)) return t;
  const last = t.split(",").pop()!.trim().toLowerCase();
  return STATE_CODES[last] ?? t;
}

/** "&amp;" -> "&"; a campus part ("at Kent", "and Agricultural & Mechanical College") is not a college. */
export function cleanCollege(college: string): string {
  const c = college.replace(/&amp;?/g, "&").replace(/&#39;|&apos;|&rsquo;/g, "'").replace(/\s+/g, " ").trim();
  return /^(?:at|and|in|of)\b/i.test(c) ? "" : c;
}

/** Every way the same person can be recognised: LinkedIn link, email, name at university. */
export function rowKeys(r: Pick<Row, "linkedin" | "email" | "name" | "org">): string[] {
  const keys: string[] = [];
  if (r.linkedin) keys.push(profileKey(r.linkedin));
  if (r.email) keys.push(`mail:${r.email.trim().toLowerCase()}`);
  if (r.name && r.org) keys.push(`who:${r.name}|${r.org}`.toLowerCase().replace(/\s+/g, " "));
  return keys;
}

/** The Excel file is open in another program (Excel): it cannot be replaced right now. */
export class FileBusyError extends Error {
  override name = "FileBusyError";
}

/** Empty row with every column present. */
export function blankRow(): Row {
  return Object.fromEntries(COLUMNS.map((c) => [c.key, ""])) as Row;
}

function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return "";
  if (typeof v === "object") {
    if ("text" in v && typeof v.text === "string") return v.text.trim(); // hyperlink
    if ("hyperlink" in v && typeof v.hyperlink === "string") return v.hyperlink.trim();
    if ("result" in v) return String(v.result ?? "").trim(); // formula
    if ("richText" in v && Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("").trim();
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v).trim();
}

/** Reads the people in a list made before (.xlsx or .csv, any of our column layouts; missing columns stay empty). */
export async function readLeadRows(path: string): Promise<Row[]> {
  const wb = new ExcelJS.Workbook();
  const ws = /\.csv$/i.test(path) ? await wb.csv.readFile(path) : (await wb.xlsx.readFile(path), wb.worksheets[0]);
  if (!ws) return [];
  const head = (ws.getRow(1).values as unknown[]).map((v) => String(v ?? "").trim().toLowerCase());
  const at = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const idx = {
    subject: at("subject"), name: at("name"), title: at("title"), org: at("university", "company", "organization"),
    college: at("college / school", "college"), collegeSource: at("college source"), location: at("location"),
    email: at("email"), emailFrom: at("email from"), howFound: at("how found"), linkedin: at("linkedin", "linkedin url", "linkedin_url"), check: at("email check"), foundOn: at("found on"),
  };
  const first = at("first name", "first_name"), last = at("last name", "last_name");
  const rows: Row[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const get = (i: number) => (i > 0 ? cellText(row.getCell(i).value) : "");
    const r = Object.fromEntries(Object.entries(idx).map(([k, i]) => [k, get(i)])) as Row;
    if (!r.name) r.name = `${get(first)} ${get(last)}`.trim();
    if (!r.name && !r.linkedin && !r.email) return;
    if (!r.college) { const g = guessCollege(r.org, r.title, r.subject); r.org = g.university; r.college = g.college; r.collegeSource = g.source; }
    r.location = stateCode(r.location);
    r.college = cleanCollege(r.college);
    if (!r.college) r.collegeSource = "";
    rows.push(r);
  });
  return rows;
}

/** Writes the rows to path through a temporary file, so a failed write never damages the list that is there. */
export async function saveRows(rows: Row[], path: string): Promise<void> {
  await mkdir(dirname(resolve(path)), { recursive: true });
  rows.sort((a, b) => a.subject.localeCompare(b.subject) || a.org.localeCompare(b.org) || a.name.localeCompare(b.name));
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Leads");
  ws.columns = COLUMNS.map((c) => ({ ...c }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  for (const r of rows) ws.addRow(r);
  ws.autoFilter = { from: "A1", to: `${String.fromCharCode(64 + COLUMNS.length)}1` };
  const tmp = `${path}.tmp-${process.pid}.xlsx`;
  await wb.xlsx.writeFile(tmp);
  try {
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") throw new FileBusyError(`${path} is open in another program (Excel?). Close it and run again.`);
    throw e;
  }
}

/**
 * The people from a verify report, added to the Excel list at path. When the file is already there, its people
 * are kept and only people not in it yet are added (same LinkedIn link = same person), each with today's date in
 * "Found on". Nothing is drafted or sent. Returns how many were added and how many the file holds now.
 */
export async function writeLeadsXlsx(report: RunReport, path: string): Promise<{ added: number; total: number }> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = existsSync(path) ? await readLeadRows(path) : [];
  const keys = new Set(rows.flatMap(rowKeys));
  const found = [
    ...report.passed.map((l) => ({ l, check: "passed" })),
    ...report.quarantined.map((q) => ({ l: q.lead, check: emailCheck(q.lead, q.result.failure_reason) })),
  ];
  let added = 0;
  for (const { l, check } of found) {
    const c = guessCollege(l.company_name, l.title, l.subject ?? "");
    const r: Row = {
      subject: l.subject ?? "", name: `${l.first_name} ${l.last_name}`.trim(), title: l.title, org: c.university,
      college: c.college, collegeSource: c.source,
      location: stateCode(l.location), email: l.email ?? "", emailFrom: l.email ? (l.email_source ?? "") : "", howFound: "linkedin", linkedin: l.linkedin_url ?? "", check, foundOn: today,
    };
    if (rowKeys(r).some((k) => keys.has(k))) continue;
    for (const k of rowKeys(r)) keys.add(k);
    rows.push(r); added += 1;
  }
  await mkdir(dirname(resolve(path)), { recursive: true });
  await saveRows(rows, path);
  return { added, total: rows.length };
}

export const LOOKUP_FAILED = "email lookup failed (run retry-emails)";

function emailCheck(lead: LeadRecord, reason?: string): string {
  if (reason === "MISSING_EMAIL") return lead.email_lookup === "failed" ? LOOKUP_FAILED : "no email found";
  return `held back: ${reason ?? "unknown"}`;
}

/**
 * Looks up the email again for people in the list who have none: by default only where the lookup failed,
 * with all=true also where it found nothing. Changes the file in place. Never drafts or sends anything.
 */
export async function retryEmails(
  path: string,
  finder: EmailFinder,
  opts: { all?: boolean; limit?: number } = {},
): Promise<{ tried: number; found: number; failed: number }> {
  const rows = await readLeadRows(path);
  const todo = rows.filter((r) => !r.email && (r.check === LOOKUP_FAILED || (opts.all && r.check === "no email found")));
  const pick = opts.limit ? todo.slice(0, opts.limit) : todo;
  let found = 0, failed = 0;
  for (const r of pick) {
    const [first, ...rest] = r.name.split(/\s+/);
    const lead = {
      lead_id: profileKey(r.linkedin) || r.name, first_name: first ?? "", last_name: rest.join(" "), title: r.title,
      company_name: r.org, location: r.location, source: "gemini_xray" as const,
      ...(/^https?:\/\//.test(r.linkedin) ? { linkedin_url: r.linkedin } : {}),
    } as LeadRecord;
    const got = await finder.find(lead);
    if (got.email) { r.email = got.email; r.emailFrom = got.email_source ?? ""; r.check = "found by retry (not checked)"; found += 1; }
    else if (got.email_lookup === "failed") { r.check = LOOKUP_FAILED; failed += 1; }
    else r.check = `no email found (${finder.name} tried)`; // --all does not pay for this person again
  }
  await saveRows(rows, path);
  return { tried: pick.length, found, failed };
}

/** Puts the people of several lists made before into one list (adds to it when it exists), one row per person. */
export async function mergeLeadFiles(out: string, files: string[]): Promise<{ added: number; total: number }> {
  const rows = existsSync(out) ? await readLeadRows(out) : [];
  const keys = new Set(rows.flatMap(rowKeys));
  let added = 0;
  for (const f of files) {
    if (resolve(f) === resolve(out)) continue;
    for (const r of await readLeadRows(f)) {
      if (rowKeys(r).some((k) => keys.has(k))) continue;
      for (const k of rowKeys(r)) keys.add(k);
      rows.push(r); added += 1;
    }
  }
  await mkdir(dirname(resolve(out)), { recursive: true });
  await saveRows(rows, out);
  return { added, total: rows.length };
}

/**
 * Adds College / School and College source to an Excel list made before (any file with University and Title
 * columns; Subject is used when present). Writes <name>-college.xlsx next to it. Returns the new path.
 */
export async function addCollegeToFile(path: string): Promise<{ out: string; rows: number; found: number }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error(`${path}: no sheet`);
  const head = (ws.getRow(1).values as unknown[]).map((v) => String(v ?? "").trim().toLowerCase());
  const col = (n: string) => head.indexOf(n);
  const uCol = col("university"), tCol = col("title"), sCol = col("subject");
  if (uCol < 1) throw new Error(`${path}: no "University" column in the first row.`);
  if (col("college / school") > 0) throw new Error(`${path} already has a College / School column.`);
  const text = (row: ExcelJS.Row, c: number) => (c > 0 ? String(row.getCell(c).value ?? "").trim() : "");
  const out = new ExcelJS.Workbook();
  const o = out.addWorksheet(ws.name || "Leads");
  const names = (ws.getRow(1).values as unknown[]).slice(1).map((v) => String(v ?? ""));
  const at = uCol; // new columns go right after University
  o.addRow([...names.slice(0, at), "College / School", "College source", ...names.slice(at)]);
  o.getRow(1).font = { bold: true };
  let rows = 0, found = 0;
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const vals = (row.values as unknown[]).slice(1, names.length + 1);
    while (vals.length < names.length) vals.push("");
    const g = guessCollege(text(row, uCol), text(row, tCol), text(row, sCol));
    vals[uCol - 1] = g.university;
    o.addRow([...vals.slice(0, at), g.college, g.source, ...vals.slice(at)]);
    rows += 1; if (g.college) found += 1;
  });
  o.columns.forEach((c, i) => { c.width = i === at || i === at + 1 ? 40 : 26; });
  o.views = [{ state: "frozen", ySplit: 1 }];
  const dest = path.replace(/\.xlsx$/i, "") + "-college.xlsx";
  await out.xlsx.writeFile(dest);
  return { out: dest, rows, found };
}
