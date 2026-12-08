/** Small state files that must never be half written: write to a temporary file, then rename over the old one. */
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, path);
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(await readFile(path, "utf8")) as T; } catch { return fallback; }
}

/** One CSV line (values quoted when needed); writes the header first when the file is new. */
export async function appendCsvLine(path: string, header: string[], values: Array<string | number>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const cell = (v: string | number) => { const t = String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const line = `${values.map(cell).join(",")}\n`;
  await appendFile(path, existsSync(path) ? line : `${header.join(",")}\n${line}`, "utf8");
}
