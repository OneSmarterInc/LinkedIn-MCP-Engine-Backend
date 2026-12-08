/**
 * The universities to search: name, state (two letters) and web domain.
 *
 * Read from reference/universities.csv (ships with the code; Ohio for the first test) and data/universities.csv
 * (yours, or made by `universities --download`). The same domain in both: data/ wins.
 *
 * `universities --download` builds data/universities.csv from the US Department of Education's IPEDS directory
 * file (free, public): four-year, degree-granting, active institutions that award master's degrees or higher.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { parse } from "csv-parse/sync";

/** size: IPEDS enrollment band, 1 (under 1,000 students) to 5 (20,000 or more); 0 when unknown. */
export interface University { name: string; state: string; domain: string; size?: number }

/** "Miami University-Oxford" / "The Ohio State University-Main Campus" -> the name people search with. */
export function searchName(name: string): string {
  return name.replace(/\s*[-–]\s*(main campus|[A-Z][\w .&']*)$/i, "").replace(/\s+/g, " ").trim() || name;
}

/** Schools with no business department (seminaries, medical, art and similar special-focus schools). */
export const NOT_BUSINESS = /seminary|theolog|rabbinic|yeshiva|bible|divinity|chiropractic|osteopathic|podiatric|optometry|acupuncture|alternative medicine|naturopath|oriental medicine|college of medicine|school of medicine|medical (?:college|university|center|sciences)|health sciences? (?:university|center)|pharmacy|school of nursing|college of nursing|law school|school of law|college of law|art institute|institute of art|school of (?:the )?art|college of art|art(?:s)? and design|conservatory|school of music|culinary|cosmetology|beauty|graduate school of engineering|psychology|massage|mortuary/i;

export const US_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD",
  "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
] as const;

/** "https://www.Ohio.edu/about" -> "ohio.edu". */
export function domainOf(web: string): string {
  return web.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\d?\./, "").split(/[/?#:]/)[0]!.replace(/\.$/, "");
}

function readCsv(path: string): University[] {
  if (!existsSync(path)) return [];
  const rows = parse(readFileSync(path, "utf8"), { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true }) as Array<Record<string, string>>;
  return rows
    .map((r) => ({ name: r.name ?? "", state: (r.state ?? "").toUpperCase(), domain: domainOf(r.domain ?? ""), size: Number(r.size) || 0 }))
    .filter((u) => u.name && /^[A-Z]{2}$/.test(u.state) && u.domain.includes("."));
}

export function universitiesPath(cwd = process.cwd()): { reference: string; yours: string } {
  return { reference: resolve(cwd, "reference", "universities.csv"), yours: resolve(cwd, "data", "universities.csv") };
}

/** All known universities, data/ overriding reference/ by domain; biggest first, then by state and name. */
export function loadUniversities(cwd = process.cwd()): University[] {
  const p = universitiesPath(cwd);
  const byDomain = new Map<string, University>();
  for (const u of [...readCsv(p.reference), ...readCsv(p.yours)]) byDomain.set(u.domain, u);
  return sortUniversities([...byDomain.values()]);
}

/** Biggest universities first (more faculty, better pages), then by state and name. */
export function sortUniversities(list: University[]): University[] {
  return list.sort((a, b) => (b.size ?? 0) - (a.size ?? 0) || a.state.localeCompare(b.state) || a.name.localeCompare(b.name));
}

/** "OH", "OH,TX" or "all" -> state codes, checked. */
export function parseStates(arg: string): string[] {
  if (/^all$/i.test(arg.trim())) return [...US_STATES];
  const codes = arg.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const bad = codes.filter((c) => !(US_STATES as readonly string[]).includes(c));
  if (bad.length) throw new Error(`Unknown state ${bad.join(", ")}. Use two-letter codes like OH,TX, or all.`);
  return codes;
}

// ---------- IPEDS download ----------

/** The files inside a .zip (stored or deflated entries). Enough for the IPEDS download; no extra package. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("Not a zip file.");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Broken zip directory.");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(dataStart, dataStart + size);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, inflateRawSync(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export type IpedsLevel = "doctoral" | "masters" | "bachelors";

/**
 * Universities from an IPEDS HD (directory) CSV. Kept: active (CYACTIVE=1), degree-granting (DEGGRANT=1),
 * four-year (ICLEVEL=1), highest degree at least the chosen level (HLOFFER: 5 bachelor's, 7 master's, 9 doctor's),
 * and, when the Carnegie column is there (C21BASIC or newer), a doctoral or master's university (15-20; with
 * "bachelors" also 21-22). Special-focus schools (seminaries, medical, art ...) are left out by name as well.
 * Columns that are missing are not used to filter.
 */
export function universitiesFromIpeds(csvText: string, level: IpedsLevel = "masters"): University[] {
  const rows = parse(csvText, { columns: (h: string[]) => h.map((x) => x.trim().toUpperCase()), skip_empty_lines: true, bom: true, relax_column_count: true, relax_quotes: true }) as Array<Record<string, string>>;
  const min = level === "doctoral" ? 9 : level === "masters" ? 7 : 5;
  const carnegieMax = level === "doctoral" ? 17 : level === "masters" ? 20 : 22;
  const carnegieCol = Object.keys(rows[0] ?? {}).filter((k) => /^C\d{2}BASIC$/.test(k)).sort().pop();
  const n = (r: Record<string, string>, k: string) => (r[k] === undefined || r[k].trim() === "" ? undefined : Number(r[k]));
  const out = new Map<string, University>();
  for (const r of rows) {
    if (n(r, "CYACTIVE") !== undefined && n(r, "CYACTIVE") !== 1) continue;
    if (n(r, "DEGGRANT") !== undefined && n(r, "DEGGRANT") !== 1) continue;
    if (n(r, "ICLEVEL") !== undefined && n(r, "ICLEVEL") !== 1) continue;
    const hl = n(r, "HLOFFER");
    if (hl !== undefined && hl < min) continue;
    const cc = carnegieCol ? n(r, carnegieCol) : undefined;
    if (cc !== undefined && cc > 0 && (cc < 15 || cc > carnegieMax)) continue;
    const state = (r.STABBR ?? "").trim().toUpperCase();
    const domain = domainOf(r.WEBADDR ?? "");
    const name = (r.INSTNM ?? "").trim();
    if (!name || NOT_BUSINESS.test(name) || !(US_STATES as readonly string[]).includes(state) || !domain.includes(".")) continue;
    const size = Math.max(0, n(r, "INSTSIZE") ?? 0);
    if (!out.has(domain)) out.set(domain, { name, state, domain, size });
  }
  return sortUniversities([...out.values()]);
}

/** IPEDS CSV files are often Windows-1252: decode as UTF-8 unless that breaks characters. */
export function decodeCsv(buf: Buffer): string {
  const utf8 = buf.toString("utf8");
  return utf8.includes("�") ? buf.toString("latin1") : utf8;
}

export function toCsv(list: University[]): string {
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return ["name,state,domain,size", ...list.map((u) => [u.name, u.state, u.domain, String(u.size ?? "")].map(cell).join(","))].join("\n") + "\n";
}

/**
 * Downloads the IPEDS directory file (tries the newest years first) and writes data/universities.csv.
 * Runs on your computer; nces.ed.gov is a public US government site. Returns the year used and the count.
 */
export async function downloadUniversities(opts: { level?: IpedsLevel; years?: number[]; fetchFn?: typeof fetch; cwd?: string } = {}): Promise<{ year: number; count: number; path: string }> {
  const years = opts.years ?? [new Date().getFullYear() - 1, new Date().getFullYear() - 2, new Date().getFullYear() - 3];
  const fetchFn = opts.fetchFn ?? fetch;
  const errors: string[] = [];
  for (const year of years) {
    const url = `https://nces.ed.gov/ipeds/datacenter/data/HD${year}.zip`;
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) { errors.push(`${year}: HTTP ${res.status}`); continue; }
      const files = unzip(Buffer.from(await res.arrayBuffer()));
      const csv = [...files.entries()].find(([name]) => /\.csv$/i.test(name) && !/_rv/i.test(name)) ?? [...files.entries()].find(([name]) => /\.csv$/i.test(name));
      if (!csv) { errors.push(`${year}: no CSV in the zip`); continue; }
      const list = universitiesFromIpeds(decodeCsv(csv[1]), opts.level);
      if (!list.length) { errors.push(`${year}: no universities matched`); continue; }
      const path = universitiesPath(opts.cwd).yours;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, toCsv(list), "utf8");
      return { year, count: list.length, path };
    } catch (err) {
      errors.push(`${year}: ${(err as Error).message}`);
    }
  }
  throw new Error(`Could not download the IPEDS university list (${errors.join("; ")}). You can also put your own data/universities.csv (columns name,state,domain).`);
}
