/**
 * Command-line entry points for the faculty directory work:
 *   directory      find faculty in university department pages (LinkedIn as fallback) and add them to the Excel list
 *   faculty-clean  move people who are not business faculty to a second file, correct subjects (no searches)
 *   universities   show the university list, or download it from IPEDS
 *   serpapi-keys   show every search key (SerpApi, Serper) and its state (free check)
 */
import type { Command } from "commander";
import { pickDepartments } from "../core/directory/departments.js";
import { moveNotBusiness, notBusinessPath, readNotBusiness } from "../core/directory/not-business-file.js";
import { correctedSubjects } from "../core/directory/subjects.js";
import { LeadBook } from "../core/lead-book.js";
import { runDirectory } from "../core/directory/run.js";
import { directoryPaths, DirectoryMemory, deptKey } from "../core/directory/run-state.js";
import { downloadUniversities, loadUniversities, parseStates, type IpedsLevel } from "../core/directory/universities.js";
import { getSerpClient, NO_KEY_MESSAGE, type PooledSerpClient } from "../lib/serpapi/client.js";
import { SERVICE } from "../lib/serpapi/services.js";

const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

function printKeys(client: PooledSerpClient): number {
  const keys = client.keys();
  if (!keys.length) { console.log(NO_KEY_MESSAGE); return 0; }
  let left = 0;
  for (const k of keys) {
    const state = k.status === "active" ? "ok" : k.status === "used_up" ? "USED UP" : k.status === "invalid" ? "WRONG KEY" : "not checked";
    console.log(`  ${SERVICE[k.service].label.padEnd(8)} ${k.label.padEnd(20)} …${k.last4}  ${state.padEnd(11)} ${k.searches_left ?? "?"} searches left${k.searches_left == null && k.service === "serper" ? " (credits shown on serper.dev)" : ""}${k.status === "used_up" && k.used_up_until ? ` (back about ${k.used_up_until.slice(0, 10)})` : ""}${k.last_error && k.status !== "active" ? `  ${k.last_error}` : ""}`);
    if (k.status !== "invalid" && k.status !== "used_up") left += k.searches_left ?? 0;
  }
  console.log(`  Total searches left: ${left}`);
  return left;
}

export function registerDirectoryCommands(program: Command): void {
  program
    .command("serpapi-keys")
    .description("Show every search key (SerpApi and Serper, portal and .env) and its state; the check uses no search")
    .action(async () => {
      const client = getSerpClient();
      await client.checkAll(true);
      printKeys(client);
    });

  program
    .command("faculty-clean")
    .description("Move people who are not business faculty to <file>-not-business.xlsx and correct subjects (no searches)")
    .option("--xlsx <file>", "the Excel list", "outputfaculty/faculty-all.xlsx")
    .action(async (o: { xlsx: string }) => {
      const book = await LeadBook.open(o.xlsx, directoryPaths().pending);
      book.remember(await readNotBusiness(o.xlsx));
      const relabelled = book.relabelAll(correctedSubjects);
      const moved = await moveNotBusiness(book, o.xlsx);
      const s = await book.save();
      const left = book.all;
      console.log(`Subjects corrected: ${relabelled}. Moved to ${notBusinessPath(o.xlsx)}: ${moved}.`);
      console.log(`${o.xlsx}: ${left.length} people, ${left.filter((r) => r.email).length} with email.${s.saved ? "" : ` ${s.busy}`}`);
    });

  program
    .command("universities")
    .description("Show how many universities each state has, or download the list (IPEDS) into data/universities.csv")
    .option("--download", "download the US Department of Education list (free) and write data/universities.csv")
    .option("--level <level>", "highest degree the university must award: doctoral, masters or bachelors", "masters")
    .option("--state <codes>", "list the universities of these states (OH, OH,TX)")
    .action(async (o: { download?: boolean; level: string; state?: string }) => {
      if (o.download) {
        if (!["doctoral", "masters", "bachelors"].includes(o.level)) throw new Error("--level must be doctoral, masters or bachelors.");
        console.log("Downloading the IPEDS directory file (about 1 MB)…");
        const r = await downloadUniversities({ level: o.level as IpedsLevel });
        console.log(`Saved ${r.count} universities (${r.year} list) to ${r.path}.`);
      }
      const all = loadUniversities();
      if (o.state) {
        for (const u of all.filter((x) => parseStates(o.state!).includes(x.state))) console.log(`  ${u.state}  ${u.name}  (${u.domain})`);
        return;
      }
      const by = new Map<string, number>();
      for (const u of all) by.set(u.state, (by.get(u.state) ?? 0) + 1);
      console.log(`${all.length} universities in ${by.size} states: ${[...by].map(([s, n]) => `${s} ${n}`).join(", ")}`);
    });

  program
    .command("directory")
    .description("Find faculty on university department pages (LinkedIn when a page fails) and add them to the Excel list")
    .requiredOption("--state <codes>", "two-letter states (OH or OH,TX) or all")
    .option("--departments <keys>", "only these: accounting, supply-chain, information-systems, analytics, management")
    .option("--max-searches <n>", "SerpApi searches this run may use; 0 = until the keys run out (default DIR_MAX_SEARCHES or 40)")
    .option("--max-minutes <n>", "minutes this run may take; 0 = no limit (default DIR_MAX_MINUTES or 15)")
    .option("--xlsx <file>", "the Excel list to add to", "outputfaculty/faculty-all.xlsx")
    .option("--no-linkedin", "pages only: do not use LinkedIn when a page gives too few people")
    .option("--plan", "show what is left to do and the keys, without searching")
    .action(async (o: { state: string; departments?: string; maxSearches?: string; maxMinutes?: string; xlsx: string; linkedin: boolean; plan?: boolean }) => {
      const env = process.env;
      const states = parseStates(o.state);
      const departments = pickDepartments(o.departments);
      const client = getSerpClient();
      console.log("Search keys (free check):");
      await client.checkAll(true);
      const left = printKeys(client);

      if (o.plan) {
        const unis = loadUniversities().filter((u) => states.includes(u.state));
        const memory = await DirectoryMemory.load(directoryPaths().memory);
        const todo = unis.flatMap((u) => departments.map((d) => deptKey(u.domain, d.key))).filter((k) => !memory.isDone(k)).length;
        console.log(`\n${unis.length} universities x ${departments.length} departments; ${todo} departments left.`);
        console.log(`At most about ${todo} searches when department pages work (fewer when one college list covers a university), more where LinkedIn is needed. Keys have ${left} left.`);
        if (!unis.length) console.log(`No universities for ${states.join(", ")}: run "universities --download" or add them to data/universities.csv.`);
        return;
      }
      if (!client.keys().some((k) => k.status !== "invalid" && k.status !== "used_up")) throw new Error("No SerpApi key with searches left.");

      let stopRequested = false;
      const onSigint = () => {
        if (stopRequested) { console.log("\nStopping now."); process.exit(130); }
        stopRequested = true;
        console.log("\nStopping after saving what was found… (Ctrl+C again to quit at once)");
      };
      process.on("SIGINT", onSigint);
      try {
        const p = await runDirectory({
          states, departments, xlsxPath: o.xlsx, client,
          maxSearches: num(o.maxSearches ?? env.DIR_MAX_SEARCHES, 40),
          maxMinutes: num(o.maxMinutes ?? env.DIR_MAX_MINUTES, 15),
          minEmails: num(env.DIR_MIN_EMAILS, 3),
          pageTimeoutMs: num(env.DIR_PAGE_TIMEOUT_S, 20) * 1000,
          maxPages: num(env.DIR_MAX_PAGES, 3),
          candidatePages: num(env.DIR_CANDIDATE_PAGES, 3),
          linkedin: o.linkedin,
          linkedinEmails: num(env.DIR_LINKEDIN_EMAILS, 10),
          concurrency: num(env.DIR_CONCURRENCY, 3),
          shouldStop: () => stopRequested,
          onEvent: (line) => console.log(line),
        });
        const paths = directoryPaths();
        console.log("");
        console.log(p.message);
        console.log(`Departments finished now: ${p.departments_done_now} (page ${p.pages_way}, LinkedIn ${p.linkedin_way}, nothing ${p.nothing_found}); left: ${p.departments_total - p.departments_done_before - p.departments_done_now}`);
        console.log(`People added: ${p.people_added} (${p.emails_added} with email). Searches used: ${p.searches_used}.`);
        console.log(`Excel: ${o.xlsx} (${p.excel_total} people)${p.pending_in_file ? ` — ${p.pending_in_file} waiting in ${paths.pending} because the file was open` : ""}`);
        console.log(`Log: ${paths.log}   Progress: ${paths.progress}`);
        printKeys(client);
      } finally {
        process.off("SIGINT", onSigint);
      }
    });
}
