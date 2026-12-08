import type { DirectoryOptions } from "./run.js";

export const FACULTY_WORKBOOK = "outputfaculty/faculty-all.xlsx";

export function directorySettings(env: NodeJS.ProcessEnv, limits: { maxSearches?: string; maxMinutes?: string } = {}) {
  const number = (value: string | undefined, fallback: number) =>
    value !== undefined && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : fallback;
  return {
    maxSearches: number(limits.maxSearches ?? env.DIR_MAX_SEARCHES, 40),
    maxMinutes: number(limits.maxMinutes ?? env.DIR_MAX_MINUTES, 15),
    minEmails: number(env.DIR_MIN_EMAILS, 3),
    pageTimeoutMs: number(env.DIR_PAGE_TIMEOUT_S, 20) * 1000,
    maxPages: number(env.DIR_MAX_PAGES, 3),
    candidatePages: number(env.DIR_CANDIDATE_PAGES, 3),
    linkedinEmails: number(env.DIR_LINKEDIN_EMAILS, 10),
    concurrency: number(env.DIR_CONCURRENCY, 3),
  } satisfies Partial<DirectoryOptions>;
}
