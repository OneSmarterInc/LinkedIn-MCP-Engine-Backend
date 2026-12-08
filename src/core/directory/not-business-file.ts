/**
 * The second Excel file next to the lead list: people who are not business faculty, with the reason in
 * "Email check" ("not business: other school: College of Engineering"). Nothing is deleted; you can check them.
 * outputfaculty/faculty-all.xlsx -> outputfaculty/faculty-all-not-business.xlsx
 */
import { existsSync } from "node:fs";
import { readLeadRows, rowKeys, saveRows, type LeadRow } from "../leads-xlsx.js";
import type { LeadBook } from "../lead-book.js";
import { splitBusiness } from "./business-filter.js";

export const notBusinessPath = (xlsxPath: string) => xlsxPath.replace(/(\.xlsx)?$/i, "-not-business.xlsx");

/** People in the not-business file, so a run never adds them back to the main list. */
export async function readNotBusiness(xlsxPath: string): Promise<LeadRow[]> {
  const p = notBusinessPath(xlsxPath);
  return existsSync(p) ? readLeadRows(p) : [];
}

/** Adds rows (with their reason) to the not-business file, skipping people already there. */
export async function appendNotBusiness(xlsxPath: string, moved: Array<{ row: LeadRow; reason: string }>): Promise<number> {
  if (!moved.length) return 0;
  const rows = await readNotBusiness(xlsxPath);
  const keys = new Set(rows.flatMap(rowKeys));
  let added = 0;
  for (const { row, reason } of moved) {
    if (rowKeys(row).some((k) => keys.has(k))) continue;
    for (const k of rowKeys(row)) keys.add(k);
    rows.push({ ...row, check: `not business: ${reason}` });
    added += 1;
  }
  await saveRows(rows, notBusinessPath(xlsxPath));
  return added;
}

/**
 * Moves the rows of the lead list that are not business faculty into the not-business file. The second file is
 * written first; only then are the rows taken out of the list (the caller saves it). Returns how many moved.
 */
export async function moveNotBusiness(book: LeadBook, xlsxPath: string): Promise<number> {
  const { moved } = splitBusiness([...book.all]);
  if (!moved.length) return 0;
  await appendNotBusiness(xlsxPath, moved);
  const out = new Set(moved.map((m) => m.row));
  book.takeOut(() => out);
  return moved.length;
}
