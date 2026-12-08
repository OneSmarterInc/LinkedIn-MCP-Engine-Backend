/**
 * Keeps the lead list to business faculty. A row is "not business" when
 *  - its College / School is clearly another school (education, engineering, nursing, law, computer science ...),
 *  - its title names another field ("Professor of Physics"), or
 *  - it came from a university-wide list (hundreds of people on one page) and its title names no business subject.
 * Business colleges are never moved, whatever else their name says ("College of Business and Engineering").
 */
import type { LeadRow } from "../leads-xlsx.js";
import { subjectFromTitle } from "./subjects.js";

/** One page with more people than this is the whole university's list, not a business school's. */
export const UNIVERSITY_WIDE = 250;

const BUSINESS_UNIT = /business|management|accoun|commerce|economic|finance|enterprise|wharton|entrepreneur/i;
const OTHER_UNIT = /education|engineering|college of information\b|school of information\b|nursing|\blaw\b|medicine|medical|health|pharmacy|dentist|veterinar|computer|computing|\bAI\b|artificial intelligence|arts (?:and|&) sciences|liberal arts|humanities|social work|architecture|music|fine arts|\bdesign\b|journalism|communication|human (?:sciences|ecology)|agricultur|natural resources|public (?:health|policy|affairs)|government|theolog|divinity|college of (?:natural |physical |life )?sciences?\b/i;
const OTHER_FIELD = /\b(?:professor|lecturer|instructor)\s+(?:of|in)\s+(?:the\s+)?(education|physics|chemistry|biology|nursing|law|english|history|music|art|arts|engineering|computer science|mathematics|math|psychology|sociology|philosophy|political science|languages?|spanish|french|kinesiology|medicine|anthropology|geology|geography|religion|theology|communication|journalism|film|theatre|theater|dance|social work|public health|criminal justice|agriculture|architecture)\b/i;

/** Why this row is not business faculty, or undefined when it is (or might be). */
export function notBusinessReason(r: Pick<LeadRow, "college" | "title">): string | undefined {
  if (r.college && OTHER_UNIT.test(r.college) && !BUSINESS_UNIT.test(r.college)) return `other school: ${r.college}`;
  const field = OTHER_FIELD.exec(r.title)?.[1];
  if (field && !subjectFromTitle(r.title)) return `teaches ${field.toLowerCase()}`;
  return undefined;
}

/** For a page with this many people: university-wide lists keep only people whose title names a business subject. */
export function keepFromBigPage(r: Pick<LeadRow, "title">, pageSize: number): boolean {
  return pageSize <= UNIVERSITY_WIDE || subjectFromTitle(r.title) !== undefined;
}

/**
 * Splits a lead list into business faculty and the rest (with the reason). Rows from directory runs that share a
 * university and a "college list" subject with more than UNIVERSITY_WIDE others came from a university-wide page.
 */
export function splitBusiness(rows: LeadRow[]): { keep: LeadRow[]; moved: Array<{ row: LeadRow; reason: string }> } {
  const groups = new Map<string, number>();
  const groupKey = (r: LeadRow) => `${r.org}|${r.college}`;
  for (const r of rows) if (r.howFound === "page" && !subjectFromTitle(r.title)) groups.set(groupKey(r), (groups.get(groupKey(r)) ?? 0) + 1);
  const keep: LeadRow[] = [];
  const moved: Array<{ row: LeadRow; reason: string }> = [];
  for (const r of rows) {
    let reason = notBusinessReason(r);
    if (!reason && r.howFound === "page" && !subjectFromTitle(r.title) && (groups.get(groupKey(r)) ?? 0) > UNIVERSITY_WIDE) {
      reason = `university-wide list (${groups.get(groupKey(r))} people on one page)`;
    }
    if (reason) moved.push({ row: r, reason }); else keep.push(r);
  }
  return { keep, moved };
}

