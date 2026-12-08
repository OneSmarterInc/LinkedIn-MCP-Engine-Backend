import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pickDepartments } from "../../src/core/directory/departments.js";
import { directoryScore, nextPageUrl, peopleOnPage } from "../../src/core/directory/directory-page.js";
import { fitsDepartment, runDirectory, type DirectoryOptions } from "../../src/core/directory/run.js";
import { directoryPaths } from "../../src/core/directory/run-state.js";
import { domainOf, parseStates, searchName, unzip, universitiesFromIpeds } from "../../src/core/directory/universities.js";
import { LeadBook } from "../../src/core/lead-book.js";
import { readLeadRows } from "../../src/core/leads-xlsx.js";
import { SerpApiKeysUsedUpError, type SerpClient, type SerpResult } from "../../src/lib/serpapi/client.js";

const PAGE = `<html><head><title>Accounting Faculty | Farmer School of Business | Miami University</title></head><body>
<div class="card"><h3>Jane A. Doe</h3><p>Associate Professor of Accounting</p><a href="mailto:doej@miamioh.edu">Email</a></div>
<div class="card"><h3>Robert Smith, Ph.D.</h3><p>Professor and Department Chair</p><p>smithr@miamioh.edu</p></div>
<div class="card"><h3>Mary O'Neil</h3><p>Academic Advisor</p><a href="mailto:oneilm@miamioh.edu">Email</a></div>
<div class="card"><h3>Department Office</h3><a href="mailto:accountancy@miamioh.edu">accountancy@miamioh.edu</a></div>
<div class="card"><h3>Visiting Scholar</h3><p>Lecturer</p><a href="mailto:lee.kim@gmail.com">x</a></div>
<div class="card"><h3>Ann Lee</h3><p>Lecturer</p><a href="mailto:leea3@fsb.miamioh.edu">Email</a></div>
<a rel="next" href="/fsb/accounting/faculty?page=2">Next</a>
</body></html>`;

describe("reading a department page", () => {
  it("keeps faculty whose name matches their .edu email; drops staff, offices and other domains", () => {
    const people = peopleOnPage(PAGE, "miamioh.edu");
    expect(people.map((p) => [p.name, p.email, p.title])).toEqual([
      ["Jane A. Doe", "doej@miamioh.edu", "Associate Professor of Accounting"],
      ["Robert Smith", "smithr@miamioh.edu", "Department Chair"],
      ["Ann Lee", "leea3@fsb.miamioh.edu", "Lecturer"],
    ]);
  });

  it("finds the next page on the same site, and scores search results", () => {
    expect(nextPageUrl(PAGE, "https://miamioh.edu/fsb/accounting/faculty")).toBe("https://miamioh.edu/fsb/accounting/faculty?page=2");
    expect(nextPageUrl('<a href="https://other.com/x">Next</a>', "https://miamioh.edu/a")).toBeUndefined();
    const words = ["accounting"];
    expect(directoryScore("https://miamioh.edu/fsb/accounting/faculty", "Faculty", "miamioh.edu", words)).toBeGreaterThan(
      directoryScore("https://miamioh.edu/news/story-1", "Accounting news", "miamioh.edu", words));
    expect(directoryScore("https://kent.edu/faculty", "Faculty", "miamioh.edu", words)).toBe(0);
    expect(directoryScore("https://miamioh.edu/cv.pdf", "Faculty", "miamioh.edu", words)).toBe(0);
  });
});

describe("university list", () => {
  it("reads IPEDS rows: four-year, active, degree-granting, master's or higher", () => {
    const csv = [
      "UNITID,INSTNM,STABBR,WEBADDR,ICLEVEL,DEGGRANT,HLOFFER,CYACTIVE",
      "1,Miami University-Oxford,OH,www.miamioh.edu/,1,1,9,1",
      "2,Tiny College,OH,https://tiny.edu,1,1,5,1",
      "3,Some Community College,OH,www.scc.edu,2,1,3,1",
      "4,Closed U,OH,closed.edu,1,1,9,2",
      "5,Guam U,GU,guam.edu,1,1,9,1",
    ].join("\n");
    expect(universitiesFromIpeds(csv)).toEqual([{ name: "Miami University-Oxford", state: "OH", domain: "miamioh.edu", size: 0 }]);
    expect(universitiesFromIpeds(csv, "bachelors").map((u) => u.domain)).toEqual(["miamioh.edu", "tiny.edu"]);
    expect(domainOf("HTTPS://www.Ohio.edu/about/")).toBe("ohio.edu");
    expect(parseStates("oh, tx")).toEqual(["OH", "TX"]);
    expect(parseStates("all")).toHaveLength(51);
    expect(() => parseStates("XX")).toThrow(/Unknown state/);
    expect(() => pickDepartments("accounting,nope")).toThrow(/Unknown department nope/);
  });

  it("keeps business universities only, biggest first, and searches with the plain name", () => {
    const csv = [
      "UNITID,INSTNM,STABBR,WEBADDR,ICLEVEL,DEGGRANT,HLOFFER,CYACTIVE,INSTSIZE,C21BASIC",
      "1,Small Masters University,OH,small.edu,1,1,7,1,2,19",
      "2,The Ohio State University-Main Campus,OH,osu.edu,1,1,9,1,5,15",
      "3,Air Force Institute of Technology-Graduate School of Engineering & Management,OH,afit.edu,1,1,9,1,1,30",
      "4,American Institute of Alternative Medicine,OH,aiam.edu,1,1,7,1,1,26",
      "5,Trinity Lutheran Seminary,OH,tls.edu,1,1,7,1,1,0",
    ].join("\n");
    expect(universitiesFromIpeds(csv).map((u) => u.domain)).toEqual(["osu.edu", "small.edu"]);
    expect(searchName("The Ohio State University-Main Campus")).toBe("The Ohio State University");
    expect(searchName("Miami University-Oxford")).toBe("Miami University");
    expect(searchName("Kent State University")).toBe("Kent State University");
  });

  it("keeps LinkedIn people who teach in this department", () => {
    const acc = pickDepartments("accounting")[0]!;
    expect(fitsDepartment("Professor of Accounting", acc)).toBe(true);
    expect(fitsDepartment("Associate Professor at Kent State", acc)).toBe(true);
    expect(fitsDepartment("Professor of Physics at Air Force Institute", acc)).toBe(false);
    expect(fitsDepartment("Enlisted Air Force", acc)).toBe(false);
    expect(fitsDepartment("Director of Business Operations", acc)).toBe(false);
  });

  it("opens a zip (deflated entry)", () => {
    const data = Buffer.from("name,state,domain\nA,OH,a.edu\n");
    const comp = deflateRawSync(data);
    const name = Buffer.from("hd2024.csv");
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
    const cdStart = local.length + name.length + comp.length;
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(cdStart, 16);
    const zip = Buffer.concat([local, name, comp, central, name, end]);
    expect(unzip(zip).get("hd2024.csv")?.toString()).toBe(data.toString());
  });
});

// ---------- whole runs with a fake SerpApi and fake pages ----------

type Answer = (q: string) => Record<string, unknown>;
function fakeClient(answer: Answer, keysLeft = Infinity): SerpClient & { queries: string[] } {
  const queries: string[] = [];
  let left = keysLeft;
  return {
    queries,
    get used() { return queries.length; },
    keys: () => [],
    async search(params: Record<string, string>): Promise<SerpResult> {
      if (left <= 0) throw new SerpApiKeysUsedUpError("All SerpApi keys are used up or wrong. test (…1234): used up.");
      left -= 1;
      queries.push(params.q ?? "");
      return { ok: true, status: 200, body: answer(params.q ?? "") as SerpResult["body"], keyLabel: "test" };
    },
  };
}

const pages: Record<string, string> = {
  "https://miamioh.edu/fsb/accounting/faculty": PAGE.replace(/<a rel="next"[^>]*>Next<\/a>/, ""),
  "https://www.kent.edu/business/accounting/faculty": "<html><body><div id='app'></div></body></html>", // JavaScript page: nothing to read
  "https://www.kent.edu/business/people/jdoe": "<p>Contact Jon Doe: jdoe@kent.edu</p>",
};
const fetchFn = (async (url: string) => {
  const html = pages[String(url)];
  return html ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("missing", { status: 404 });
}) as typeof fetch;

const answers: Answer = (q) => {
  if (q.startsWith("site:miamioh.edu")) return { organic_results: [{ link: "https://miamioh.edu/fsb/accounting/faculty", title: "Accounting Faculty" }] };
  if (q.startsWith("site:kent.edu")) return { organic_results: [{ link: "https://www.kent.edu/business/accounting/faculty", title: "Accounting Faculty" }] };
  if (q.startsWith("site:linkedin.com/in/") && q.includes("Kent State")) {
    return { organic_results: [{ link: "https://www.linkedin.com/in/jondoe", title: "Jon Doe - Professor of Accounting - Kent State University | LinkedIn" }] };
  }
  if (q.includes('"Jon Doe"')) return { organic_results: [{ link: "https://www.kent.edu/business/people/jdoe", title: "Jon Doe | Kent State University", snippet: "Professor" }] };
  return { organic_results: [] };
};

function setup(extra: Partial<DirectoryOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dir-"));
  const client = fakeClient(answers);
  const opts: DirectoryOptions = {
    states: ["OH"], departments: pickDepartments("accounting"), xlsxPath: join(dir, "faculty-all.xlsx"), outDir: join(dir, "out"), client,
    maxSearches: 0, maxMinutes: 0, minEmails: 2, pageTimeoutMs: 1000, maxPages: 3, candidatePages: 3, linkedin: true, linkedinEmails: 5, concurrency: 2,
    universities: [{ name: "Miami University", state: "OH", domain: "miamioh.edu" }, { name: "Kent State University", state: "OH", domain: "kent.edu" }],
    fetchFn, onEvent: () => {}, ...extra,
  };
  return { dir, client, opts };
}

describe("directory run", () => {
  it("uses the page when it works, LinkedIn when it does not, saves everything, and never repeats work", async () => {
    const { client, opts } = setup();
    const p = await runDirectory(opts);
    expect(p).toMatchObject({ stopped: "done", departments_done_now: 2, pages_way: 1, linkedin_way: 1, people_added: 4, emails_added: 4 });
    const rows = await readLeadRows(opts.xlsxPath);
    const jane = rows.find((r) => r.email === "doej@miamioh.edu")!;
    expect(jane).toMatchObject({ subject: "Accounting", name: "Jane A. Doe", org: "Miami University", college: "Farmer School of Business", howFound: "page", emailFrom: "page", location: "OH" });
    expect(rows.find((r) => r.name === "Jon Doe")).toMatchObject({ email: "jdoe@kent.edu", howFound: "linkedin", emailFrom: "google", linkedin: "https://www.linkedin.com/in/jondoe" });
    expect(client.queries).toHaveLength(5); // miami page; kent page, kent business directory (web), kent linkedin, jon's email
    const log = readFileSync(directoryPaths(opts.outDir).log, "utf8");
    expect(log.split("\n")[0]).toBe("time,state,university,domain,department,how_found,people,with_email,searches,key,note");

    const again = await runDirectory(opts);
    expect(again).toMatchObject({ departments_done_now: 0, departments_done_before: 2, searches_used: 0, stopped: "done" });
    expect(client.queries).toHaveLength(5);
  });

  it("stops at the search limit and continues next time", async () => {
    const { opts, client } = setup({ maxSearches: 1, concurrency: 1 });
    const p = await runDirectory(opts);
    expect(p).toMatchObject({ stopped: "search_limit", departments_done_now: 1, searches_used: 1, coverage: { OH: { completed: 1, total: 2 } } });
    const next = await runDirectory({ ...opts, maxSearches: 10 });
    expect(next).toMatchObject({ stopped: "done", departments_done_before: 1, departments_done_now: 1, coverage: { OH: { completed: 2, total: 2 } } });
    expect(client.queries).toHaveLength(5);
  });

  it("when every key is used up mid-department: saves what it has, does not mark it finished", async () => {
    const { opts } = setup({ concurrency: 1 });
    opts.client = fakeClient(answers, 3); // miami page + kent page + kent web directory; kent's LinkedIn search fails
    const p = await runDirectory(opts);
    expect(p.stopped).toBe("keys_used_up");
    expect(p.message).toMatch(/used up/);
    expect(p.departments_done_now).toBe(1);
    expect((await readLeadRows(opts.xlsxPath)).length).toBe(3);
    const progress = JSON.parse(readFileSync(directoryPaths(opts.outDir).progress, "utf8"));
    expect(progress.stopped).toBe("keys_used_up");
    const later = await runDirectory({ ...opts, client: fakeClient(answers) });
    expect(later).toMatchObject({ stopped: "done", departments_done_now: 1 });
  });

  it("Ctrl+C: finishes saving and stops", async () => {
    let asked = false;
    const { opts } = setup({ concurrency: 1, shouldStop: () => asked });
    opts.onEvent = (line) => { if (line.includes(" · ")) asked = true; }; // Ctrl+C after the first department
    const p = await runDirectory(opts);
    expect(p).toMatchObject({ stopped: "stopped_by_you", departments_done_now: 1 });
    expect(existsSync(opts.xlsxPath)).toBe(true);
  });
});

describe("lead book", () => {
  it("moves people left pending (Excel was open) into the file at the next save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "book-"));
    const pending = join(dir, "pending.json");
    writeFileSync(pending, JSON.stringify([{ subject: "Accounting", name: "Ann Lee", title: "", org: "Miami University", college: "", collegeSource: "", location: "OH", email: "leea@miamioh.edu", emailFrom: "page", howFound: "page", linkedin: "", check: "", foundOn: "2026-12-07" }]));
    const book = await LeadBook.open(join(dir, "all.xlsx"), pending);
    expect(book.unsavedCount).toBe(1);
    expect(book.has({ email: "LEEA@miamioh.edu" })).toBe(true);
    expect((await book.save()).saved).toBe(true);
    expect(existsSync(pending)).toBe(false);
    expect((await readLeadRows(join(dir, "all.xlsx")))[0]!.email).toBe("leea@miamioh.edu");
  });
});

describe("subject from the title", () => {
  it("reads the subject a title names, supply chain before management", async () => {
    const { subjectFromTitle, subjectFor, correctedSubjects, COLLEGE_LIST } = await import("../../src/core/directory/subjects.js");
    expect(subjectFromTitle("Associate Professor of Accounting")).toBe("Accounting");
    expect(subjectFromTitle("Professor of Supply Chain Management")).toBe("Supply Chain Management");
    expect(subjectFromTitle("Assistant Professor of Management Information Systems")).toBe("Information Systems");
    expect(subjectFromTitle("Clinical Professor of Marketing")).toBe("Marketing");
    expect(subjectFromTitle("Professor at Ohio State University")).toBeUndefined();
    const acc = pickDepartments("accounting")[0]!;
    expect(subjectFor("Professor", acc, "https://kent.edu/business/accounting/faculty", "Faculty")).toBe("Accounting");
    expect(subjectFor("Professor", acc, "https://kent.edu/business/faculty-directory", "Faculty and Staff")).toBe(COLLEGE_LIST);
    expect(subjectFor("Professor of Finance", acc, "https://kent.edu/business/faculty-directory", "Faculty")).toBe("Finance");
    const rows = [
      ...Array.from({ length: 40 }, (_, i) => ({ subject: "Supply Chain Management", title: i === 0 ? "Professor of Accounting" : "Professor", org: "Kent State University", howFound: "page" })),
      { subject: "Accounting", title: "Lecturer", org: "Ohio University", howFound: "page" },
    ];
    const c = correctedSubjects(rows);
    expect(c.get(rows[0]!)).toBe("Accounting");
    expect(c.get(rows[1]!)).toBe(COLLEGE_LIST);
    expect(c.has(rows[40]!)).toBe(false);
  });
});

describe("whole-college list", () => {
  it("one college-wide page covers the university's other departments without more searches", async () => {
    const people = Array.from({ length: 25 }, (_, i) => `<div><h3>Pat Nam${String.fromCharCode(97 + i)}son</h3><p>Professor</p><a href="mailto:nam${String.fromCharCode(97 + i)}son@big.edu">Email</a></div>`).join("");
    const html = `<html><head><title>Faculty and Staff Directory | College of Business</title></head><body>${people}</body></html>`;
    const fetchBig = (async () => new Response(html, { headers: { "content-type": "text/html" } })) as typeof fetch;
    const client = fakeClient(() => ({ organic_results: [{ link: "https://big.edu/business/directory", title: "Faculty and Staff Directory" }] }));
    const dir = mkdtempSync(join(tmpdir(), "college-"));
    const p = await runDirectory({
      states: ["OH"], departments: pickDepartments(), xlsxPath: join(dir, "all.xlsx"), outDir: join(dir, "out"), client,
      maxSearches: 0, maxMinutes: 0, minEmails: 3, pageTimeoutMs: 1000, maxPages: 1, candidatePages: 1, linkedin: true, linkedinEmails: 5, concurrency: 2,
      universities: [{ name: "Big University", state: "OH", domain: "big.edu" }], fetchFn: fetchBig, onEvent: () => {},
    });
    expect(p).toMatchObject({ stopped: "done", departments_done_now: 5, people_added: 25 });
    expect(client.queries).toHaveLength(1);
    const rows = await readLeadRows(join(dir, "all.xlsx"));
    expect(new Set(rows.map((r) => r.subject))).toEqual(new Set(["Business (college list)"]));
  });
});

describe("business faculty only", () => {
  it("says why a row is not business faculty", async () => {
    const { notBusinessReason, keepFromBigPage } = await import("../../src/core/directory/business-filter.js");
    expect(notBusinessReason({ college: "Harvard Graduate School of Education", title: "Lecturer" })).toMatch(/other school/);
    expect(notBusinessReason({ college: "Manning College of Information & Computer Sciences", title: "Professor" })).toMatch(/other school/);
    expect(notBusinessReason({ college: "College of Business and Engineering", title: "Professor" })).toBeUndefined();
    expect(notBusinessReason({ college: "The Wharton School", title: "Professor" })).toBeUndefined();
    expect(notBusinessReason({ college: "", title: "Professor of Physics" })).toMatch(/physics/);
    expect(notBusinessReason({ college: "", title: "Professor of Practice" })).toBeUndefined();
    expect(keepFromBigPage({ title: "Professor" }, 900)).toBe(false);
    expect(keepFromBigPage({ title: "Professor of Accounting" }, 900)).toBe(true);
    expect(keepFromBigPage({ title: "Professor" }, 40)).toBe(true);
  });

  it("moves non-business rows to a second file and never adds them back", async () => {
    const { moveNotBusiness, readNotBusiness, notBusinessPath } = await import("../../src/core/directory/not-business-file.js");
    const { blankRow } = await import("../../src/core/leads-xlsx.js");
    const dir = mkdtempSync(join(tmpdir(), "nb-"));
    const xlsx = join(dir, "faculty-all.xlsx");
    const r = (name: string, college: string, email: string) => ({ ...blankRow(), name, org: "U", college, email, howFound: "page", subject: "Accounting" });
    const book = await LeadBook.open(xlsx, join(dir, "pending.json"));
    book.add([r("Ann Lee", "College of Business", "lee@u.edu"), r("Bo Kim", "College of Engineering", "kim@u.edu")]);
    expect(await moveNotBusiness(book, xlsx)).toBe(1);
    await book.save();
    expect((await readLeadRows(xlsx)).map((x) => x.name)).toEqual(["Ann Lee"]);
    const nb = await readNotBusiness(xlsx);
    expect(nb[0]).toMatchObject({ name: "Bo Kim", check: "not business: other school: College of Engineering" });
    expect(notBusinessPath(xlsx)).toBe(join(dir, "faculty-all-not-business.xlsx"));
    const again = await LeadBook.open(xlsx, join(dir, "pending.json"));
    again.remember(nb);
    expect(again.add([r("Bo Kim", "College of Engineering", "kim@u.edu")])).toHaveLength(0);
  });
});

describe("filling empty and old subjects", () => {
  it("uses the title, then the current name, then 'not stated'", async () => {
    const { correctedSubjects, NOT_STATED } = await import("../../src/core/directory/subjects.js");
    const rows = [
      { subject: "", title: "Associate Professor of Operations Management", org: "Ohio University", howFound: "" },
      { subject: "", title: "Assistant Professor of Entrepreneurship", org: "Miami University", howFound: "" },
      { subject: "", title: "Professor", org: "Cleveland State University", howFound: "" },
      { subject: "SAP", title: "Professor", org: "U", howFound: "" },
      { subject: "Financial Accounting", title: "Professor of Accounting", org: "U", howFound: "" },
      { subject: "Defense Acquisition", title: "Professor", org: "U", howFound: "" },
    ];
    const c = correctedSubjects(rows);
    expect(rows.map((r) => c.get(r) ?? r.subject)).toEqual(["Supply Chain Management", "Management", NOT_STATED, "Information Systems", "Accounting", "Defense Acquisition"]);
  });
});
