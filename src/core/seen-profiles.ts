import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import ExcelJS from "exceljs";
import type { RunReport } from "./pipeline.js";
import { normalizeLinkedinUrl } from "./sources/types.js";

/**
 * What a campaign already did with `verify`, so a repeat run does no work twice:
 *  - profiles: LinkedIn URLs already found; skipped before the email lookup (no credit spent twice)
 *  - queries:  each search (title + state + subject) and the next result page to read; -1 = no more results
 * One file per campaign: <out>/seen-profiles/<campaign>.json.
 */
export interface CampaignMemory { seen: Set<string>; queries: Map<string, number> }

export const seenFile = (outDir: string, campaign: string) =>
  join(outDir, "seen-profiles", `${campaign.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "campaign"}.json`);

export async function loadMemory(outDir: string, campaign: string): Promise<CampaignMemory> {
  try {
    const raw = JSON.parse(await readFile(seenFile(outDir, campaign), "utf8")) as string[] | { profiles?: string[]; queries?: Record<string, number> };
    if (Array.isArray(raw)) return { seen: new Set(raw), queries: new Map() }; // file from before 7 Dec 2026
    return { seen: new Set(raw.profiles ?? []), queries: new Map(Object.entries(raw.queries ?? {})) };
  } catch {
    return { seen: new Set(), queries: new Map() };
  }
}

/** Kept for callers that only need the profiles. */
export async function loadSeen(outDir: string, campaign: string): Promise<Set<string>> {
  return (await loadMemory(outDir, campaign)).seen;
}

/** Adds every person this run found (with or without an email) and saves profiles and searches. Returns the profile count. */
export async function saveSeen(outDir: string, campaign: string, seen: Set<string>, report: RunReport, queries: Map<string, number> = new Map()): Promise<number> {
  for (const l of [...report.passed, ...report.quarantined.map((q) => q.lead)]) if (l.linkedin_url) seen.add(l.linkedin_url);
  const path = seenFile(outDir, campaign);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ profiles: [...seen], queries: Object.fromEntries(queries) }));
  return seen.size;
}

/**
 * LinkedIn links from lists made earlier (an Excel or CSV with a "LinkedIn" column), so those people are not
 * looked up again. Returns how many new links were added to `seen`.
 */
export async function addSeenFromFiles(seen: Set<string>, files: string[]): Promise<number> {
  const before = seen.size;
  for (const f of files) {
    const wb = new ExcelJS.Workbook();
    const ws = extname(f).toLowerCase() === ".csv" ? await wb.csv.readFile(f) : (await wb.xlsx.readFile(f)).worksheets[0];
    if (!ws) continue;
    const head = (ws.getRow(1).values as unknown[]).map((v) => String(v ?? "").trim().toLowerCase());
    const col = head.findIndex((h) => h === "linkedin" || h === "linkedin_url" || h === "linkedin url");
    if (col < 1) throw new Error(`${f}: no "LinkedIn" column in the first row.`);
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const v = row.getCell(col).value;
      const text = typeof v === "object" && v && "text" in v ? String((v as { text: unknown }).text) : String(v ?? "");
      const url = normalizeLinkedinUrl(text.trim());
      if (url) seen.add(url);
    });
  }
  return seen.size - before;
}
