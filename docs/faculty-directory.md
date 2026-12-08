# Faculty directory: finding Flexee faculty with SerpApi

Goal: name, email, university, college/school and subject of US faculty in the departments that match the Flexee
simulations. Nothing is drafted or sent. Everything goes into one Excel file: `outputfaculty/faculty-all.xlsx`.

## One-time setup
1. Portal → **Search keys** (admins): add every key (service, name, key). Services: **Serper** (serper.dev, 2,500
   free searches, then about $1 / 1,000; used first) and **SerpApi** (250 free a month; also runs Google Jobs).
   "Check all keys" uses no search. `SERPAPI_KEY` / `SERPER_API_KEY` in `.env` also count. Keys are stored encrypted in `data/serpapi-keys.sqlite`;
   keep `data/serpapi-keys.secret` next to it (without it the stored keys cannot be read).
2. Universities: `reference/universities.csv` has Ohio for the first test. For every state:
   `npx tsx src/main.ts universities --download` writes `data/universities.csv` from the US Department of Education
   list (four-year universities that award master's degrees or higher). Edit that file to add or remove schools.

## Run from the portal

Open **Runs → Find leads** as an administrator. Choose all U.S. states and DC or select specific states, then start the Flexee faculty search. The portal uses the directory search and time limits below. Start again with the same coverage to continue after a limit, and use **Download Excel** for the accumulated workbook. Coverage counts track completed departments, including searches that found no leads.

The portal, the directory command, and the faculty cleanup command share a file lock. Run them from the same backend directory and with the same lock configuration.

## Commands
| What | Command | Searches |
|---|---|---|
| Keys and searches left | `npx tsx src/main.ts serpapi-keys` | 0 |
| What is left to do | `npx tsx src/main.ts directory --state OH --plan` | 0 |
| Small test | `npx tsx src/main.ts directory --state OH --max-searches 10` | 10 |
| One state | `npx tsx src/main.ts directory --state OH` | DIR_MAX_SEARCHES |
| Overnight, all states | `npx tsx src/main.ts directory --state all --max-searches 0 --max-minutes 0` | until done or keys used up |

Options: `--departments accounting,analytics` (only some), `--no-linkedin` (pages only), `--xlsx <file>`.

## What one run does
Universities go biggest first. For each university, its departments in order (not finished before):
1. One search `site:<domain> <department> faculty directory`; the best pages on the university's own site are read
   for free (up to DIR_MAX_PAGES "next" pages). Kept: .edu email on that university's domain, a nearby name that
   matches the email, a faculty title (staff roles and office addresses are left out).
2. Fewer than DIR_MIN_EMAILS people: one more web search on the same site for the business college's faculty and
   staff directory.
3. When a page is the whole business college's list (20+ people, not about one department), it covers the
   university's other departments too: they are marked "college-list" and cost no search.
4. Still too few: LinkedIn (one search for professors of that subject there), then one search per person on the
   university's own site for the email (DIR_LINKEDIN_EMAILS at most).
5. Subject: from each person's title ("Professor of Accounting"); else the department when the page is about it;
   else "Business (college list)".
6. The people go into the Excel file at once; then the department is marked finished in `out/directory/memory.json`.

## Business faculty only
- Pages listing hundreds of people (the whole university) keep only people whose title names a business subject.
- People from other schools (education, engineering, nursing, law, computer science ...) or whose title names another
  field ("Professor of Physics") are moved to `outputfaculty/faculty-all-not-business.xlsx`, with the reason in
  "Email check". This happens at the start of every run; `npx tsx src/main.ts faculty-clean` does it on its own
  (no searches). People in that file are never added back.

## Saving and stopping
- Saved after every department. The Excel file is written through a temporary file, so it is never half written.
- Excel open: new people wait in `out/directory/pending.json` and move into the file at the next save or run.
- Stops (all keys used up, search or time limit, Ctrl+C, 5 errors in a row) save first. A department cut off half way
  is redone next time; people already in the file are not added or paid for again.
- `out/directory/progress.json`: the last run. `out/directory/log.csv`: one line per department.
- Restart = the same command.

## Excel columns
Subject, Name, Title, University, College / School, College source, Location, Email, Email from (page / google),
How found (page / linkedin), LinkedIn, Email check, Found on.

## Settings (.env)
DIR_MAX_SEARCHES (40), DIR_MAX_MINUTES (15), DIR_MIN_EMAILS (3), DIR_PAGE_TIMEOUT_S (20), DIR_MAX_PAGES (3),
DIR_CANDIDATE_PAGES (3), DIR_LINKEDIN_EMAILS (10), DIR_CONCURRENCY (3).
