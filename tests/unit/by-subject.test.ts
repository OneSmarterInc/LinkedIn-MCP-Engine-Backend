import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { CampaignConfig } from "../../src/config/schema.js";
import { writeLeadsXlsx } from "../../src/core/leads-xlsx.js";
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
    expect(await writeLeadsXlsx(report, path)).toBe(2);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(path);
    const ws = wb.getWorksheet("Leads")!;
    expect(ws.getRow(1).values).toEqual([undefined, "Subject", "Name", "Title", "University", "College / School", "College source", "Location", "Email", "LinkedIn", "Email check"]);
    expect(ws.getRow(2).getCell(1).value).toBe("Accounting");
    expect(ws.getRow(2).getCell(8).value).toBe("ann@osu.edu");
    expect(ws.getRow(3).getCell(10).value).toBe("no email found");
  });
});
