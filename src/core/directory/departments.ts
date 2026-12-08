/**
 * The university departments searched for Flexee faculty, one per group of simulations.
 * `query` goes into the directory search, `linkedin` into the LinkedIn search when the page way fails,
 * `subject` is what the Excel file shows.
 */
export interface Department {
  key: string;
  label: string;
  subject: string;
  query: string;
  linkedin: string;
  simulations: string;
  /** Words of this field: a LinkedIn "Professor of X" whose X has none of them belongs to another department. */
  fields: string[];
}

export const DEPARTMENTS: readonly Department[] = [
  { key: "accounting", label: "Accounting", subject: "Accounting", query: "accounting faculty directory", linkedin: "Accounting", simulations: "Financial Accounting", fields: ["account", "tax", "audit", "business"] },
  { key: "supply-chain", label: "Supply Chain / Operations", subject: "Supply Chain Management", query: "supply chain operations management faculty directory", linkedin: "Supply Chain", simulations: "Supply Chain, SC Executive, Defense Acquisitions", fields: ["supply", "operation", "logistic", "procurement", "acquisition", "management", "business"] },
  { key: "information-systems", label: "Information Systems / MIS", subject: "Information Systems", query: "information systems MIS faculty directory", linkedin: "Information Systems", simulations: "MIS, ERP", fields: ["information", "system", "mis", "technology", "computer", "cyber", "data", "business", "decision"] },
  { key: "analytics", label: "Business Analytics", subject: "Business Analytics", query: "business analytics faculty directory", linkedin: "Business Analytics", simulations: "Data Analytics", fields: ["analytic", "data", "statistic", "decision", "quantitative", "operation", "information", "business"] },
  { key: "management", label: "Management / Strategy", subject: "Management", query: "management department faculty directory", linkedin: "Management", simulations: "Business Process Management", fields: ["management", "strategy", "business", "organization", "entrepreneur", "leadership", "operation"] },
];

/** Departments by key ("accounting,analytics"); all when empty. Unknown keys are an error naming the valid ones. */
export function pickDepartments(keys?: string): Department[] {
  if (!keys?.trim()) return [...DEPARTMENTS];
  const wanted = keys.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean);
  const bad = wanted.filter((k) => !DEPARTMENTS.some((d) => d.key === k));
  if (bad.length) throw new Error(`Unknown department ${bad.join(", ")}. Use: ${DEPARTMENTS.map((d) => d.key).join(", ")}.`);
  return DEPARTMENTS.filter((d) => wanted.includes(d.key));
}
