import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { CampaignConfig } from "../../src/config/schema.js";
import { addSeenFromFiles, loadMemory, saveSeen } from "../../src/core/seen-profiles.js";
import type { RunReport } from "../../src/core/pipeline.js";
import { noEmailFinder } from "../../src/core/sources/email-finder.js";
import { sourceFromSearch } from "../../src/core/sources/xray.js";
import { getSearch } from "../../src/lib/search/index.js";
import type { PeopleQuery, PersonHit, SearchProvider } from "../../src/lib/search/provider.js";
import { orgFromSnippet, parseResultTitle, SerpApiSearchProvider, type FetchLike } from "../../src/lib/search/serpapi.js";

describe("SerpApi people search (no Gemini)", () => {
  it("reads name, title and university from a Google result line", () => {
    expect(parseResultTitle("Jane Doe, PhD - Associate Professor of Accounting - Ohio University | LinkedIn"))
      .toEqual({ name: "Jane Doe", title: "Associate Professor of Accounting", org: "Ohio University" });
    expect(parseResultTitle("Raj Patel - Miami University | LinkedIn")).toEqual({ name: "Raj Patel", title: "", org: "Miami University" });
    expect(parseResultTitle("Sam Lee - Professor of Supply Chain | LinkedIn")).toEqual({ name: "Sam Lee", title: "Professor of Supply Chain", org: "" });
    expect(orgFromSnippet("Professor of Analytics. Experience: Xavier University · Education: ...")).toBe("Xavier University");
    expect(orgFromSnippet("Lecturer at The Ohio State University, Columbus")).toBe("The Ohio State University");
  });

  it("sends the X-ray query with the page, keeps LinkedIn profiles only", async () => {
    let url = "";
    const fetchFn: FetchLike = async (u) => {
      url = u;
      return { ok: true, status: 200, json: async () => ({ organic_results: [
        { title: "Jane Doe - Professor of Accounting - Kent State University | LinkedIn", link: "https://www.linkedin.com/in/janedoe" },
        { title: "Accounting Faculty - Kent State", link: "https://www.kent.edu/faculty" },
      ] }) };
    };
    const p = new SerpApiSearchProvider("k", fetchFn);
    const hits = await p.findPeople({ title: "Professor", location: "Ohio", keywords: ["University"], subject: "Accounting", page: 2 }, 10);
    expect(hits).toEqual([{ full_name: "Jane Doe", title: "Professor of Accounting", company_name: "Kent State University", location: "Ohio", linkedin_url: "https://www.linkedin.com/in/janedoe" }]);
    const q = new URL(url).searchParams;
    expect(q.get("engine")).toBe("google");
    expect(q.get("start")).toBe("20");
    expect(q.get("q")).toContain('"Accounting"');
  });

  it("needs SERPAPI_KEY, and is chosen with SEARCH_PROVIDER=serpapi", () => {
    expect(() => getSearch({ SEARCH_PROVIDER: "serpapi" })).toThrow(/SERPAPI_KEY/);
    expect(getSearch({ SEARCH_PROVIDER: "serpapi", SERPAPI_KEY: "k" }).name).toBe("serpapi");
  });

  it("tries a slow search once more before giving up", async () => {
    let calls = 0;
    const fetchFn: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      return { ok: true, status: 200, json: async () => ({ organic_results: [{ title: "Jane Doe - Professor - Ohio University | LinkedIn", link: "https://www.linkedin.com/in/jd" }] }) };
    };
    expect(await new SerpApiSearchProvider("k", fetchFn).findPeople({ title: "Professor", location: "Ohio", keywords: [] }, 10)).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("an empty month stops the run with a clear message", async () => {
    const fetchFn: FetchLike = async () => ({ ok: false, status: 429, json: async () => ({ error: "Your account has run out of searches." }) });
    await expect(new SerpApiSearchProvider("k", fetchFn).findPeople({ title: "Professor", location: "Ohio", keywords: [] }, 10)).rejects.toThrow(/used up/);
  });
});

describe("no work twice", () => {
  const cfg = CampaignConfig.parse({
    campaign_name: "Flexee Faculty", mode: "CORPORATE", sourcing_provider: "gemini_xray",
    target_geography: ["Ohio"], decision_maker_titles: ["Professor"], industry_keywords: ["University", "Accounting", "ERP"],
    offer: "a free trial of a Flexee simulation", sender_company: "Flexee",
  });
  const paging = (pages: Record<string, number>): SearchProvider & { asked: PeopleQuery[] } => {
    const asked: PeopleQuery[] = [];
    return {
      name: "serpapi", asked,
      async findPeople(q: PeopleQuery): Promise<PersonHit[]> {
        asked.push(q);
        const n = (pages[q.subject!] ?? 0) > (q.page ?? 0) ? 10 : 3; // full pages, then a short last page
        return Array.from({ length: n }, (_, i) => ({ full_name: `P${i} X`, title: "Professor", company_name: "U", location: "Ohio", linkedin_url: `https://www.linkedin.com/in/${q.subject}-${q.page}-${i}`.toLowerCase() }));
      },
    };
  };

  it("a repeat run reads the next page, and a search that ran out is not run again", async () => {
    const log = new Map<string, number>();
    const s1 = paging({ Accounting: 5, ERP: 0 });
    await sourceFromSearch(cfg, 100, s1, noEmailFinder, { bySubject: true, queryLog: log });
    expect(s1.asked.map((q) => `${q.subject}:${q.page}`)).toEqual(["Accounting:0", "ERP:0"]);
    const s2 = paging({ Accounting: 5, ERP: 0 });
    await sourceFromSearch(cfg, 100, s2, noEmailFinder, { bySubject: true, queryLog: log });
    expect(s2.asked.map((q) => `${q.subject}:${q.page}`)).toEqual(["Accounting:1"]); // ERP ran out after page 0
  });

  it("a timed-out search is skipped (others kept, it runs again next time); a used-up month stops the run", async () => {
    const log = new Map<string, number>();
    const flaky: SearchProvider = {
      name: "serpapi",
      async findPeople(q: PeopleQuery): Promise<PersonHit[]> {
        if (q.subject === "ERP") throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        return Array.from({ length: 10 }, (_, i) => ({ full_name: `P${i} X`, title: "Professor", company_name: "U", location: "Ohio", linkedin_url: `https://www.linkedin.com/in/acc-${i}` }));
      },
    };
    const r = await sourceFromSearch(cfg, 100, flaky, noEmailFinder, { bySubject: true, queryLog: log });
    expect(r.leads).toHaveLength(10);
    expect([...log.keys()].some((k) => k.includes("erp"))).toBe(false);
    const empty: SearchProvider = { name: "serpapi", async findPeople() { throw new (await import("../../src/lib/search/serpapi.js")).SerpApiSetupError("SerpApi: out (searches for this month are used up)."); } };
    await expect(sourceFromSearch(cfg, 100, empty, noEmailFinder, { bySubject: true })).rejects.toThrow(/used up/);
  });

  it("remembers searches with the profiles, and reads the old file format", async () => {
    const out = mkdtempSync(join(tmpdir(), "mem-"));
    await saveSeen(out, "Flexee Faculty", new Set(["https://www.linkedin.com/in/a"]), { passed: [], quarantined: [] } as unknown as RunReport, new Map([["k", 2]]));
    const m = await loadMemory(out, "Flexee Faculty");
    expect([...m.seen]).toEqual(["https://www.linkedin.com/in/a"]);
    expect(m.queries.get("k")).toBe(2);
  });

  it("people in earlier Excel or CSV lists are added to the skip list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lists-"));
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet("Faculty");
    ws.addRow(["Name", "LinkedIn"]); ws.addRow(["A", "https://www.linkedin.com/in/aaa/"]); ws.addRow(["B", ""]);
    await wb.xlsx.writeFile(join(dir, "old.xlsx"));
    const csv = new ExcelJS.Workbook(); const cs = csv.addWorksheet("x");
    cs.addRow(["Name", "LinkedIn"]); cs.addRow(["C", "https://www.linkedin.com/in/ccc"]);
    await csv.csv.writeFile(join(dir, "old.csv"));
    const seen = new Set<string>();
    expect(await addSeenFromFiles(seen, [join(dir, "old.xlsx"), join(dir, "old.csv")])).toBe(2);
    expect([...seen].sort()).toEqual(["https://www.linkedin.com/in/aaa", "https://www.linkedin.com/in/ccc"]);
  });
});
