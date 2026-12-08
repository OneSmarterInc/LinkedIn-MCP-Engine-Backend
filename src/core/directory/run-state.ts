/**
 * What the directory runs remember, in out/directory/:
 *   memory.json    every university department that is finished, and how (never searched or paid for again)
 *   progress.json  the last run: what it was doing, counts, why it stopped
 *   log.csv        one line per department, for checking the work in Excel
 *   pending.json   people found while the Excel file was open (moved into it at the next save)
 */
import { resolve } from "node:path";
import { appendCsvLine, readJson, writeJsonAtomic } from "../json-file.js";

/** "college-list": the university's whole-college faculty list, found for another department, covers this one. */
export type HowFound = "page" | "linkedin" | "nothing" | "college-list";

export interface DoneEntry { at: string; how: HowFound; people: number; emails: number; searches: number }

export interface DirectoryPaths { dir: string; memory: string; progress: string; log: string; pending: string }

export function directoryPaths(outDir = "out"): DirectoryPaths {
  const dir = resolve(outDir, "directory");
  return { dir, memory: resolve(dir, "memory.json"), progress: resolve(dir, "progress.json"), log: resolve(dir, "log.csv"), pending: resolve(dir, "pending.json") };
}

export const deptKey = (domain: string, dept: string) => `${domain}|${dept}`;

export class DirectoryMemory {
  private constructor(private readonly path: string, private readonly done: Record<string, DoneEntry>) {}

  static async load(path: string): Promise<DirectoryMemory> {
    const raw = await readJson<{ done?: Record<string, DoneEntry> }>(path, {});
    return new DirectoryMemory(path, raw.done ?? {});
  }

  isDone(key: string): boolean { return key in this.done; }
  get count(): number { return Object.keys(this.done).length; }

  async markDone(key: string, entry: DoneEntry): Promise<void> {
    this.done[key] = entry;
    await writeJsonAtomic(this.path, { done: this.done });
  }
}

export type StopReason = "done" | "search_limit" | "time_limit" | "keys_used_up" | "stopped_by_you" | "error";

export interface Progress {
  started_at: string;
  updated_at: string;
  states: string[];
  coverage?: Record<string, { total: number; completed: number }>;
  current?: string;
  departments_total: number;
  departments_done_before: number;
  departments_done_now: number;
  people_added: number;
  emails_added: number;
  searches_used: number;
  pages_way: number;
  linkedin_way: number;
  nothing_found: number;
  excel_total: number;
  pending_in_file: number;
  stopped?: StopReason;
  message?: string;
  last_error?: string;
}

export const writeProgress = (path: string, p: Progress) => writeJsonAtomic(path, { ...p, updated_at: new Date().toISOString() });

const LOG_HEADER = ["time", "state", "university", "domain", "department", "how_found", "people", "with_email", "searches", "key", "note"];

export function logDepartment(path: string, v: { state: string; university: string; domain: string; department: string; how: string; people: number; emails: number; searches: number; key: string; note?: string }): Promise<void> {
  return appendCsvLine(path, LOG_HEADER, [new Date().toISOString(), v.state, v.university, v.domain, v.department, v.how, v.people, v.emails, v.searches, v.key, v.note ?? ""]);
}
