import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { CampaignConfig } from "../../src/config/schema.js";
import { LOOKUP_FAILED, mergeLeadFiles, readLeadRows, retryEmails, writeLeadsXlsx } from "../../src/core/leads-xlsx.js";
import type { RunReport } from "../../src/core/pipeline.js";
import { noEmailFinder } from "../../src/core/sources/email-finder.js";
import { buildSubjectQueries, sourceFromSearch } from "../../src/core/sources/xray.js";
import { buildXrayQuery } from "../../src/lib/search/gemini.js";
import type { PeopleQuery, PersonHit, SearchProvider } from "../../src/lib/search/provider.js";

const cfg = CampaignConfig.parse({
  campaign_name: "Flexee Faculty", mode: "CORPORATE", sourcing_provider: "gemini_xray",
  target_geography: ["Ohio", "Texas"], decision_maker_titles: ["Professor", "Lecturer"],
  industry_keywords: ["University", "Supply Chain Management", "Accounting"],
  offer: "a free trial of a Flexee simulation", sender_company: "Flexee",
});

describe("subject search (verify --by-subject)", () => {
  it("one query per subject and state; University stays as the place word; subjects take turns", () => {
    const q = buildSubjectQueries(cfg);
    expect(q.map((x) => `${x.location}/${x.subject}`)).toEqual(["Ohio/Supply Chain Management", "Ohio/Accounting", "Texas/Supply Chain Management", "Texas/Accounting"]);
    expect(q[0]).toMatchObject({ title: "Professor", keywords: ["University"] });
  });

  it("the subject is required in the Google query", () => {
    expect(buildXrayQuery({ title: "Professor", location: "Ohio", keywords: ["University"], subject: "Accounting" }))
      .toBe('site:linkedin.com/in/ "Professor" "Ohio" "Accounting" ("University")');
  });

  it("each lead carries the subject it was found for", async () => {
    const fake: SearchProvider = {
      name: "fake",
      async findPeople(q: PeopleQuery): Promise<PersonHit[]> {
        const slug = `${q.location}-${q.subject}`.toLowerCase().replace(/[^a-z]+/g, "-");
        return [{ full_name: `Pat ${q.location}`, title: `Professor of ${q.subject}`, company_name: `${q.location} State University`, location: q.location, linkedin_url: `https://www.linkedin.com/in/${slug}` }];
      },
    };
    const r = await sourceFromSearch(cfg, 10, fake, noEmailFinder, { bySubject: true });
    expect(r.leads.map((l) => l.subject)).toEqual(["Supply Chain Management", "Accounting", "Supply Chain Management", "Accounting"]);
  });
});

describe("repeat runs bring new people", () => {
  it("skips profiles found earlier before the email lookup, and names them in the search", async () => {
    const asked: PeopleQuery[] = [];
    const fake: SearchProvider = {
      name: "fake",
      async findPeople(q: PeopleQuery): Promise<PersonHit[]> {
        asked.push(q);
        return [
          { full_name: "Old Person", title: "Professor", company_name: "U", location: q.location, linkedin_url: "https://www.linkedin.com/in/old" },
          { full_name: "New Person", title: "Professor", company_name: "U", location: q.location, linkedin_url: `https://www.linkedin.com/in/new-${q.location}-${q.subject}`.toLowerCase().replace(/ /g, "-") },
        ];
      },
    };
    let lookups = 0;
    const finder = { name: "count", find: async () => { lookups += 1; return {}; } };
    const r = await sourceFromSearch(cfg, 50, fake, finder as never, { bySubject: true, seenBefore: new Set(["https://www.linkedin.com/in/old"]) });
    expect(r.leads.every((l) => l.first_name === "New")).toBe(true);
    expect(r.skipped.filter((s) => s.reason === "FOUND_IN_EARLIER_RUN").length).toBe(1);
    expect(lookups).toBe(r.leads.length);
    expect(asked[0]!.exclude).toEqual(["https://www.linkedin.com/in/old"]);
  });

  it("remembers everyone a run found, with or without an email", async () => {
    const { loadSeen, saveSeen } = await import("../../src/core/seen-profiles.js");
    const out = mkdtempSync(join(tmpdir(), "seen-"));
    const l = (u: string) => ({ linkedin_url: u }) as never;
    await saveSeen(out, "Flexee Faculty", new Set(), { passed: [l("https://www.linkedin.com/in/a")], quarantined: [{ lead: l("https://www.linkedin.com/in/b") }] } as unknown as RunReport);
    expect([...(await loadSeen(out, "Flexee Faculty"))].sort()).toEqual(["https://www.linkedin.com/in/a", "https://www.linkedin.com/in/b"]);
    expect((await loadSeen(out, "Other")).size).toBe(0);
  });
});

describe("lead list Excel", () => {
  it("writes Subject, Name, Title, University, Email, and keeps people with no email", async () => {
    const lead = (n: string, subject: string, email?: string) => ({ lead_id: n, first_name: n, last_name: "Doe", title: `Professor of ${subject}`, company_name: "Ohio State University", location: "Columbus, OH", linkedin_url: `https://www.linkedin.com/in/${n}`, source: "gemini_xray" as const, subject, ...(email ? { email } : {}) });
    const report = {
      passed: [lead("ann", "Accounting", "ann@osu.edu")],
      quarantined: [{ lead: lead("bob", "Supply Chain Management"), result: { passed: false, failure_reason: "MISSING_EMAIL" } }],
    } as unknown as RunReport;
    const path = join(mkdtempSync(join(tmpdir(), "leads-")), "faculty.xlsx");
    expect(await writeLeadsXlsx(report, path)).toEqual({ added: 2, total: 2 });
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(path);
    const ws = wb.getWorksheet("Leads")!;
    expect(ws.getRow(1).values).toEqual([undefined, "Subject", "Name", "Title", "University", "College / School", "College source", "Location", "Email", "Email from", "How found", "LinkedIn", "Email check", "Found on"]);
    expect(ws.getRow(2).getCell(1).value).toBe("Accounting");
    expect(ws.getRow(2).getCell(8).value).toBe("ann@osu.edu");
    expect(ws.getRow(3).getCell(12).value).toBe("no email found");
  });

  it("adds to the file that is there: keeps old people, adds only new ones", async () => {
    const lead = (n: string, url = `https://www.linkedin.com/in/${n}`) => ({ lead_id: n, first_name: n, last_name: "Doe", title: "Professor of Accounting", company_name: "Miami University", location: "Oxford, OH", linkedin_url: url, source: "gemini_xray" as const, subject: "Accounting", email: `${n}@miamioh.edu` });
    const path = join(mkdtempSync(join(tmpdir(), "leads-")), "all.xlsx");
    await writeLeadsXlsx({ passed: [lead("ann")], quarantined: [] } as unknown as RunReport, path);
    const r = await writeLeadsXlsx({ passed: [lead("ann", "https://linkedin.com/in/ANN/?x=1"), lead("cal")], quarantined: [] } as unknown as RunReport, path);
    expect(r).toEqual({ added: 1, total: 2 });
    const rows = await readLeadRows(path);
    expect(rows.map((x) => x.name)).toEqual(["ann Doe", "cal Doe"]);
    expect(rows[0]!.college).toBe("Farmer School of Business");
  });

  it("marks a failed lookup, and retry-emails fills it in later", async () => {
    const { seamlessEmailFinder } = await import("../../src/core/sources/email-finder.js");
    const down = seamlessEmailFinder({ apiKey: "k", guessPattern: false, fetchFn: (async () => new Response("no credits", { status: 402 })) as typeof fetch, poll: { pollMs: 0 } });
    const lead = (n: string) => ({ lead_id: n, first_name: n, last_name: "Doe", title: "Professor of Accounting", company_name: "Miami University", location: "Oxford, OH", linkedin_url: `https://www.linkedin.com/in/${n}`, source: "gemini_xray" as const, subject: "Accounting" });
    const a = { ...lead("ann"), ...(await down.find(lead("ann") as never)) };
    expect(a.email_lookup).toBe("failed");
    const path = join(mkdtempSync(join(tmpdir(), "retry-")), "all.xlsx");
    await writeLeadsXlsx({ passed: [], quarantined: [
      { lead: a, result: { passed: false, failure_reason: "MISSING_EMAIL" } },
      { lead: lead("bob"), result: { passed: false, failure_reason: "MISSING_EMAIL" } },
    ] } as unknown as RunReport, path);
    expect((await readLeadRows(path)).map((r) => r.check)).toEqual([LOOKUP_FAILED, "no email found"]);
    const asked: string[] = [];
    const up = { name: "fake", find: async (l: { first_name: string }) => { asked.push(l.first_name); return { email: `${l.first_name}@miamioh.edu` }; } };
    expect(await retryEmails(path, up as never)).toEqual({ tried: 1, found: 1, failed: 0 });
    expect(asked).toEqual(["ann"]);
    expect(await retryEmails(path, up as never, { all: true })).toEqual({ tried: 1, found: 1, failed: 0 });
    const rows = await readLeadRows(path);
    expect(rows.map((r) => r.email)).toEqual(["ann@miamioh.edu", "bob@miamioh.edu"]);
    expect(rows[0]!.college).toBe("Farmer School of Business");
  });

  it("merge-xlsx puts old lists (also without College columns, or CSV) into one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "merge-"));
    const old = new ExcelJS.Workbook(); const ws = old.addWorksheet("Leads");
    ws.addRow(["Subject", "Name", "Title", "University", "Email", "LinkedIn"]);
    ws.addRow(["Accounting", "Ann Doe", "Professor of Accounting", "Kent State University", "ann@kent.edu", "https://www.linkedin.com/in/ann"]);
    await old.xlsx.writeFile(join(dir, "faculty-2.xlsx"));
    writeFileSync(join(dir, "faculty.csv"), "Subject,Name,Title,University,Email,LinkedIn\nAccounting,Ann Doe,Professor,Kent State University,ann@kent.edu,https://www.linkedin.com/in/ann/\nERP,Ben Roe,Professor,Ohio University,ben@ohio.edu,https://www.linkedin.com/in/ben\n");
    const out = join(dir, "faculty-all.xlsx");
    expect(await mergeLeadFiles(out, [join(dir, "faculty-2.xlsx"), join(dir, "faculty.csv")])).toEqual({ added: 2, total: 2 });
    const rows = await readLeadRows(out);
    expect(rows.find((x) => x.name === "Ann Doe")!.college).toBe("Ambassador Crawford College of Business and Entrepreneurship");
    expect(await mergeLeadFiles(out, [join(dir, "faculty.csv")])).toEqual({ added: 0, total: 2 });
  });
});
