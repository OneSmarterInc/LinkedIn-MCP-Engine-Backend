import ExcelJS from "exceljs";
import { guessCollege } from "./college.js";
import type { RunReport } from "./pipeline.js";

/**
 * A plain lead list from a verify report: one row per person found, with the subject they were found for.
 * People with no usable email are kept, with the reason in the last column. Nothing is drafted or sent.
 */
export async function writeLeadsXlsx(report: RunReport, path: string): Promise<number> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Leads");
  ws.columns = [
    { header: "Subject", key: "subject", width: 28 },
    { header: "Name", key: "name", width: 26 },
    { header: "Title", key: "title", width: 40 },
    { header: "University", key: "org", width: 36 },
    { header: "College / School", key: "college", width: 44 },
    { header: "College source", key: "collegeSource", width: 32 },
    { header: "Location", key: "location", width: 24 },
    { header: "Email", key: "email", width: 34 },
    { header: "LinkedIn", key: "linkedin", width: 44 },
    { header: "Email check", key: "check", width: 26 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  const rows = [
    ...report.passed.map((l) => ({ l, check: "passed" })),
    ...report.quarantined.map((q) => ({ l: q.lead, check: q.result.failure_reason === "MISSING_EMAIL" ? "no email found" : `held back: ${q.result.failure_reason ?? "unknown"}` })),
  ].sort((a, b) => (a.l.subject ?? "").localeCompare(b.l.subject ?? "") || a.l.company_name.localeCompare(b.l.company_name));
  for (const { l, check } of rows) {
    const c = guessCollege(l.company_name, l.title, l.subject ?? "");
    ws.addRow({
      subject: l.subject ?? "", name: `${l.first_name} ${l.last_name}`.trim(), title: l.title, org: c.university,
      college: c.college, collegeSource: c.source,
      location: l.location, email: l.email ?? "", linkedin: l.linkedin_url ?? "", check,
    });
  }
  ws.autoFilter = { from: "A1", to: "J1" };
  await wb.xlsx.writeFile(path);
  return rows.length;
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
