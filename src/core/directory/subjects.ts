/**
 * Which subject a faculty member teaches, from their own title, so the Subject column is right even when one page
 * lists the whole business college. Order matters: "Supply Chain Management" is supply chain, not management.
 */
import type { Department } from "./departments.js";

/** Used when neither the title nor the page says which department a person is in. */
export const COLLEGE_LIST = "Business (college list)";

const RULES: Array<[RegExp, string]> = [
  [/operations research|management science/i, "Business Analytics"],
  [/supply chain|logistics|procurement|purchasing|operations management|operations and|operations &|\boperations\b|acquisition/i, "Supply Chain Management"],
  [/analytics|data science|business intelligence|statistic|decision science|quantitative|management science|operations research/i, "Business Analytics"],
  [/information systems|information technology|\bmis\b|cyber|computer information|enterprise systems|\berp\b|\bsap\b/i, "Information Systems"],
  [/accounting|accountancy|taxation|\btax\b|audit/i, "Accounting"],
  [/finance|financial (?!accounting)|banking|real estate|insurance/i, "Finance"],
  [/marketing|advertising|sales|consumer/i, "Marketing"],
  [/economics|economist/i, "Economics"],
  [/management|strategy|strategic|entrepreneur|organizational|organisation|leadership|human resource|business administration|international business/i, "Management"],
];

/** The subject a title names ("Associate Professor of Accounting" -> "Accounting"); undefined when it names none. */
export function subjectFromTitle(title: string): string | undefined {
  const t = title.replace(/\b(?:at|,)\s.*$/i, ""); // "Professor of X at Ohio State" -> drop the school part
  for (const [re, subject] of RULES) if (re.test(t)) return subject;
  return undefined;
}

/** True when the page's address or title is about this department, not the whole college. */
export function pageIsForDepartment(url: string, pageTitle: string, d: Department): boolean {
  const text = `${url} ${pageTitle}`.toLowerCase();
  const keys: Record<string, RegExp> = {
    accounting: /accounting|accountancy|acct/,
    "supply-chain": /supply|operations|logistics|scm|opsm/,
    "information-systems": /information[-_ ]?systems|\bmis\b|\/mis|isom|isys|information[-_ ]technology|\/is\//,
    analytics: /analytics|data[-_ ]science|bana|decision[-_ ]science/,
    management: /management|mgmt|strategy/,
  };
  return keys[d.key]?.test(text) ?? false;
}

/** Subject for one person found on a page. */
export function subjectFor(title: string, d: Department, pageUrl: string, pageTitle: string): string {
  return subjectFromTitle(title) ?? (pageIsForDepartment(pageUrl, pageTitle, d) ? d.subject : COLLEGE_LIST);
}

/** At least this many page rows with one subject at one university, none naming a subject in the title: a college list. */
const COLLEGE_LIST_SIZE = 35;

/** Used when a person's subject cannot be told from anything we have. */
export const NOT_STATED = "Business (subject not stated)";

/** Search words used as subjects by the first runs -> the subject names used now. */
const OLD_SUBJECTS: Record<string, string> = {
  "financial accounting": "Accounting", "management accounting": "Accounting", "managerial accounting": "Accounting",
  "operations management": "Supply Chain Management", "supply chain": "Supply Chain Management",
  "enterprise systems": "Information Systems", erp: "Information Systems", sap: "Information Systems", mis: "Information Systems",
  "data analytics": "Business Analytics", analytics: "Business Analytics", "business process management": "Management",
};

/**
 * Subjects for rows already in the file:
 *  - empty subject: from the title, else "Business (subject not stated)";
 *  - old search words ("Financial Accounting", "SAP"): from the title, else the current name for that subject;
 *  - rows from directory runs: from the title, or "college list" when a page gave that university and subject a
 *    large group of people whose titles name no subject.
 */
export function correctedSubjects<T extends { subject: string; title: string; org: string; howFound: string }>(rows: T[]): Map<T, string> {
  const out = new Map<T, string>();
  const group = new Map<string, number>();
  for (const r of rows) if (r.howFound === "page" && !subjectFromTitle(r.title)) group.set(`${r.org}|${r.subject}`, (group.get(`${r.org}|${r.subject}`) ?? 0) + 1);
  for (const r of rows) {
    const fromTitle = subjectFromTitle(r.title);
    let s: string;
    if (!r.subject.trim()) s = fromTitle ?? NOT_STATED;
    else if (OLD_SUBJECTS[r.subject.trim().toLowerCase()]) s = fromTitle ?? OLD_SUBJECTS[r.subject.trim().toLowerCase()]!;
    else if (r.howFound !== "page" && r.howFound !== "linkedin") continue;
    else s = fromTitle ?? (r.howFound === "page" && r.subject !== COLLEGE_LIST && (group.get(`${r.org}|${r.subject}`) ?? 0) >= COLLEGE_LIST_SIZE ? COLLEGE_LIST : r.subject);
    if (s !== r.subject) out.set(r, s);
  }
  return out;
}
