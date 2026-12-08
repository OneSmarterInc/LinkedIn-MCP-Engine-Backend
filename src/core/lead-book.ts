/**
 * The lead list kept in memory for a long run, saved to Excel after every step.
 *
 * The Excel file is read once at the start. add() skips people already in it (same LinkedIn link, email, or name at
 * the same university). save() writes the whole list through a temporary file, so the file is never half written.
 * When Excel has the file open, the new people go to a pending file next to the run's state instead, and the next
 * save (or the next run) moves them into the Excel file. Nothing found is lost.
 */
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { FileBusyError, readLeadRows, rowKeys, saveRows, type LeadRow } from "./leads-xlsx.js";
import { writeJsonAtomic } from "./json-file.js";

export interface SaveResult { saved: boolean; pending: number; busy?: string }

export class LeadBook {
  private rows: LeadRow[] = [];
  private readonly keys = new Set<string>();
  private unsaved = 0;

  private constructor(readonly xlsxPath: string, readonly pendingPath: string) {}

  /** Reads the Excel file (when there) and any people left pending by an earlier run. */
  static async open(xlsxPath: string, pendingPath: string): Promise<LeadBook> {
    const book = new LeadBook(xlsxPath, pendingPath);
    for (const r of existsSync(xlsxPath) ? await readLeadRows(xlsxPath) : []) book.put(r);
    if (existsSync(pendingPath)) {
      const pending = JSON.parse(await readFile(pendingPath, "utf8")) as LeadRow[];
      book.unsaved += pending.filter((r) => book.put(r)).length;
    }
    return book;
  }

  private put(r: LeadRow): boolean {
    const ks = rowKeys(r);
    if (ks.some((k) => this.keys.has(k))) return false;
    for (const k of ks) this.keys.add(k);
    this.rows.push(r);
    return true;
  }

  /** True when this person is already in the list. */
  has(r: Partial<Pick<LeadRow, "linkedin" | "email" | "name" | "org">>): boolean {
    return rowKeys({ linkedin: r.linkedin ?? "", email: r.email ?? "", name: r.name ?? "", org: r.org ?? "" }).some((k) => this.keys.has(k));
  }

  /** Adds the people not in the list yet; returns those. */
  add(rows: LeadRow[]): LeadRow[] {
    const added = rows.filter((r) => this.put(r));
    this.unsaved += added.length;
    return added;
  }

  /**
   * Takes rows out of the list (they stay known, so the same people are never added again); returns them.
   * Used to move people who are not business faculty to their own file.
   */
  takeOut(pick: (rows: LeadRow[]) => Set<LeadRow>): LeadRow[] {
    const out = pick(this.rows);
    if (!out.size) return [];
    this.rows = this.rows.filter((r) => !out.has(r));
    this.unsaved += out.size;
    return [...out];
  }

  /** People who are known but not in this list (moved elsewhere): add() skips them. */
  remember(rows: LeadRow[]): void {
    for (const r of rows) for (const k of rowKeys(r)) this.keys.add(k);
  }

  /** Applies new subjects worked out over all rows (row -> subject); returns how many changed. */
  relabelAll(newSubjects: (rows: LeadRow[]) => Map<LeadRow, string>): number {
    const changes = newSubjects(this.rows);
    for (const [r, s] of changes) r.subject = s;
    this.unsaved += changes.size;
    return changes.size;
  }

  get size(): number { return this.rows.length; }
  /** The rows in the list now (read only). */
  get all(): readonly LeadRow[] { return this.rows; }
  get unsavedCount(): number { return this.unsaved; }

  /** Writes the Excel file; when it is open in Excel, keeps everything in the pending file instead. */
  async save(): Promise<SaveResult> {
    if (!this.unsaved && existsSync(this.xlsxPath)) return { saved: true, pending: 0 };
    try {
      await saveRows([...this.rows], this.xlsxPath);
      this.unsaved = 0;
      await rm(this.pendingPath, { force: true });
      return { saved: true, pending: 0 };
    } catch (err) {
      if (!(err instanceof FileBusyError)) throw err;
      // Keep only people the Excel file does not have yet.
      let inFile = new Set<string>();
      try { if (existsSync(this.xlsxPath)) inFile = new Set((await readLeadRows(this.xlsxPath)).flatMap(rowKeys)); } catch { /* unreadable: keep all */ }
      const pending = this.rows.filter((r) => !rowKeys(r).some((k) => inFile.has(k)));
      await writeJsonAtomic(this.pendingPath, pending);
      return { saved: false, pending: pending.length, busy: err.message };
    }
  }
}
