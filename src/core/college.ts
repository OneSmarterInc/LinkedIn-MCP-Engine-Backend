import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The college or school a faculty member works in, without any paid lookup:
 *  1. the university text already names it ("The Ohio State University Fisher College of Business")
 *  2. the title names it ("Professor, Farmer School of Business")
 *  3. an engineering title -> College of Engineering (to check)
 *  4. a business subject at a university whose business school is known -> that business school
 * Otherwise empty, marked "check the profile".
 *
 * Known business schools: BUSINESS_SCHOOLS below, plus your own in data/business-schools.json
 * ({ "University name": "School name" }), which is read when present.
 */
export const BUSINESS_SCHOOLS: Record<string, string> = {
  "kent state university": "Ambassador Crawford College of Business and Entrepreneurship",
  "miami university": "Farmer School of Business",
  "ohio university": "College of Business",
  "the ohio state university": "Fisher College of Business",
  "ohio state university": "Fisher College of Business",
  "university of cincinnati": "Carl H. Lindner College of Business",
  "xavier university": "Williams College of Business",
  "cleveland state university": "Monte Ahuja College of Business",
  "wright state university": "Raj Soin College of Business",
  "stephen f. austin state university": "Rusche College of Business",
  "texas a&m university": "Mays Business School",
  "texas christian university": "Neeley School of Business",
  "texas state university": "McCoy College of Business",
  "arizona state university": "W. P. Carey School of Business",
  "baylor university": "Hankamer School of Business",
  "bowling green state university": "Schmidt College of Business",
  "carnegie mellon university": "Tepper School of Business",
  "case western reserve university": "Weatherhead School of Management",
  "cornell university": "SC Johnson College of Business",
  "duke university": "Fuqua School of Business",
  "emory university": "Goizueta Business School",
  "georgia institute of technology": "Scheller College of Business",
  "georgia state university": "J. Mack Robinson College of Business",
  "indiana university": "Kelley School of Business",
  "michigan state university": "Eli Broad College of Business",
  "new york university": "Leonard N. Stern School of Business",
  "penn state university": "Smeal College of Business",
  "pennsylvania state university": "Smeal College of Business",
  "purdue university": "Mitchell E. Daniels, Jr. School of Business",
  "rice university": "Jones Graduate School of Business",
  "southern methodist university": "Cox School of Business",
  "syracuse university": "Whitman School of Management",
  "temple university": "Fox School of Business",
  "texas tech university": "Rawls College of Business",
  "the university of texas at austin": "McCombs School of Business",
  "university of texas at austin": "McCombs School of Business",
  "university of arizona": "Eller College of Management",
  "university of arkansas": "Sam M. Walton College of Business",
  "university of california, berkeley": "Haas School of Business",
  "university of california, los angeles": "Anderson School of Management",
  "university of dayton": "School of Business Administration",
  "university of florida": "Warrington College of Business",
  "university of georgia": "Terry College of Business",
  "university of houston": "C. T. Bauer College of Business",
  "university of michigan": "Stephen M. Ross School of Business",
  "university of minnesota": "Carlson School of Management",
  "university of north texas": "G. Brint Ryan College of Business",
  "university of pennsylvania": "The Wharton School",
  "university of pittsburgh": "Joseph M. Katz Graduate School of Business",
  "university of southern california": "Marshall School of Business",
  "university of tennessee": "Haslam College of Business",
  "university of toledo": "John B. and Lillian E. Neff College of Business and Innovation",
  "university of wisconsin-madison": "Wisconsin School of Business",
};

let extra: Record<string, string> | undefined;
function schools(): Record<string, string> {
  if (!extra) {
    extra = {};
    try {
      const raw = JSON.parse(readFileSync(resolve(process.cwd(), "data", "business-schools.json"), "utf8")) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && v.trim()) extra[k.trim().toLowerCase()] = v.trim();
    } catch { /* no local list */ }
  }
  return { ...BUSINESS_SCHOOLS, ...extra };
}

/** Test hook. */
export function resetCollegeCache(): void { extra = undefined; }

const BUSINESS = /accounting|accountancy|analytics|information systems|\bmis\b|\berp\b|enterprise systems|\bsap\b|supply chain|operations|logistics|entrepreneurship|management|marketing|finance|business|acquisition/i;
const COLLEGE_IN_TEXT = /((?:[A-Z][\w.&'’-]*\s+)*?(?:[A-Z][\w.&'’-]*\s+)?(?:College|School) of [A-Z][\w&'’ ,-]*?|(?:[A-Z][\w.&'’-]*\s+)+(?:Business|Law) School)(?=$|[,;|()]| - )/;

export interface CollegeGuess { university: string; college: string; source: string }

/** Splits "University X College of Y" into the university and the college. */
export function splitUniversity(text: string): { university: string; college: string } {
  // "Ohio State University's Fisher College of Business" -> "Ohio State University Fisher College of Business"
  const u = text.trim().replace(/\b(Universit(?:y|é)|Institute|College)['’]s\s+/g, "$1 ");
  const known = Object.keys(schools()).sort((a, b) => b.length - a.length).find((k) => u.toLowerCase().startsWith(`${k} `));
  if (known) {
    // "Kent State University at Kent" is a campus, not a college: only a College / School part counts.
    const rest = u.slice(known.length).trim().replace(/^[-–,]\s*/, "");
    return { university: u.slice(0, known.length), college: /^(?:at|and|in|of)\b/i.test(rest) || !/\b(?:College|School|Business)\b/.test(rest) ? "" : rest };
  }
  const m = /^(.*?\bUniversity(?: of [A-Z][\w.&']*)?)\s+(.*\b(?:College|School)\b.*)$/.exec(u);
  if (m && !/^of\b/.test(m[2]!)) return { university: m[1]!.trim(), college: m[2]!.trim() };
  return { university: u, college: "" };
}

const GENERIC = new Set(["The", "College", "School", "of", "Business", "Management", "Graduate", "Administration"]);

/** The short name people use for a business school: "McCombs", "Fisher", "Wharton". Empty when the name is generic. */
function shortName(school: string): string {
  const w = school.split(/[\s,]+/).find((t) => t.length >= 4 && /^[A-Z][a-z]/.test(t) && !GENERIC.has(t));
  return w ?? "";
}

/** "Associate Professor at McCombs ..." -> McCombs School of Business, and the full university name. */
function schoolFromShortName(university: string, title: string): { university: string; college: string } | undefined {
  const all = schools();
  const u = university.toLowerCase().replace(/\s*(\.\.\.|…)\s*$/, "").trim();
  const hits = new Map<string, string[]>();
  for (const [uni, school] of Object.entries(all)) {
    const n = shortName(school);
    if (n && new RegExp(`\\b${n}\\b`).test(title)) hits.set(school, [...(hits.get(school) ?? []), uni]);
  }
  if (hits.size !== 1) return undefined;
  const [school, unis] = [...hits][0]!;
  const full = unis.find((k) => u && k.startsWith(u)) ?? (u ? undefined : unis[0]);
  if (u && !full && !unis.includes(u)) return undefined; // the title names a school of another university
  if (!full || full === u) return { university, college: school };
  const rest = full.slice(u.length).replace(/\b[a-z]/g, (c) => c.toUpperCase());
  return { university: `${university.replace(/\s*(\.\.\.|…)\s*$/, "").trim()}${rest}`, college: school };
}

export function guessCollege(universityText: string, title = "", subject = ""): CollegeGuess {
  const { university, college } = splitUniversity(universityText);
  if (college) return { university, college, source: "from the profile" };
  const byName = schoolFromShortName(university, title);
  if (byName) return { ...byName, source: "school named in the title" };
  const inTitle = COLLEGE_IN_TEXT.exec(title);
  if (inTitle) return { university, college: inTitle[1]!.trim(), source: "from the title" };
  if (/engineering/i.test(title)) return { university, college: "College of Engineering (check)", source: "engineering title" };
  const school = schools()[university.toLowerCase()];
  if (school && (BUSINESS.test(title) || BUSINESS.test(subject))) return { university, college: school, source: "business school of this university" };
  return { university, college: "", source: "check the profile" };
}
