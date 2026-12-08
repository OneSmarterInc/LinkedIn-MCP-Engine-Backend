import { describe, expect, it } from "vitest";
import { googleThenFinder } from "../../src/core/sources/email-finder.js";
import { pickFacultyEmail } from "../../src/core/sources/google-email-finder.js";

const lead = { lead_id: "1", first_name: "Jane", last_name: "Doe", title: "Professor of Accounting", company_name: "Miami University", location: "Ohio", source: "gemini_xray" as const };
const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

describe("faculty email from Google (SerpApi)", () => {
  it("keeps only an .edu email that matches the name and the school", () => {
    const r = [
      { title: "Jane Doe | Farmer School of Business", snippet: "Contact: admissions@miamioh.edu or doej@miamioh.edu, 513-529" },
      { title: "Jane Doe - Other", snippet: "jane.doe@gmail.com jdoe@kent.edu" },
    ];
    expect(pickFacultyEmail(r, "Jane", "Doe", "Miami University")).toBe("doej@miamioh.edu");
    expect(pickFacultyEmail([{ snippet: "Email: smithb@miamioh.edu" }], "Jane", "Doe", "Miami University")).toBeUndefined();
    expect(pickFacultyEmail([{ snippet: "Jane Doe jdoe@kent.edu" }], "Jane", "Doe", "Miami University")).toBeUndefined();
  });

  it("with the university's domain: any matching email on that site counts", () => {
    const r = [{ title: "Doe, Jane | People", snippet: "jdoe@fsb.miamioh.edu jane.doe@kent.edu" }];
    expect(pickFacultyEmail(r, "Jane", "Doe", "Miami University", "miamioh.edu")).toBe("jdoe@fsb.miamioh.edu");
    expect(pickFacultyEmail(r, "Jane", "Doe", "Kent State University", "kent.edu")).toBe("jane.doe@kent.edu");
  });

  it("uses Seamless only when Google has nothing, and the Google email sets the school domain", async () => {
    let backupCalls = 0;
    const backup = { name: "seamless", find: async () => { backupCalls += 1; return { email: "jane@x.edu", email_source: "seamless" as const }; } };
    const hit = googleThenFinder("k", backup, reply({ organic_results: [{ title: "Jane Doe, Miami University", snippet: "doej@miamioh.edu" }] }));
    expect(await hit.find(lead as never)).toEqual({ email: "doej@miamioh.edu", email_source: "google", company_domain: "miamioh.edu" });
    expect(backupCalls).toBe(0);
    const miss = googleThenFinder("k", backup, reply({ organic_results: [] }));
    expect((await miss.find(lead as never)).email_source).toBe("seamless");
    expect(backupCalls).toBe(1);
  });

  it("goes straight to Seamless once the SerpApi month is used up", async () => {
    let googleCalls = 0;
    const f = (async () => { googleCalls += 1; return new Response(JSON.stringify({ error: "Your account has run out of searches." }), { status: 429 }); }) as typeof fetch;
    const backup = { name: "seamless", find: async () => ({}) };
    const finder = googleThenFinder("k", backup, f);
    await finder.find(lead as never); await finder.find(lead as never);
    expect(googleCalls).toBe(1);
  });

  it("Google alone marks a failed search for retry", async () => {
    expect(await googleThenFinder("k", undefined, reply({ error: "server" }, 500)).find(lead as never)).toEqual({ email_lookup: "failed" });
  });
});

describe("reading the faculty page", () => {
  it("opens an .edu result page when the snippet has no email", async () => {
    const { googleEmailMatch, pageText } = await import("../../src/core/sources/google-email-finder.js");
    expect(pageText('<a href="mailto:doej%40miamioh.edu">Email</a><p>jdoe [at] miamioh [dot] edu</p>')).toContain("doej@miamioh.edu");
    expect(pageText("<p>jdoe [at] miamioh [dot] edu</p>")).toContain("jdoe@miamioh.edu");
    const f = (async (url: string) => String(url).includes("serpapi")
      ? new Response(JSON.stringify({ organic_results: [
          { title: "Jane Doe - Miami University", link: "https://miamioh.edu/fsb/directory/doej.html", snippet: "Professor of Accounting" },
          { title: "Jane Doe", link: "https://example.com/x", snippet: "" }] }))
      : new Response("<html><h1>Jane Doe</h1><a href='mailto:doej@miamioh.edu'>email</a></html>", { headers: { "content-type": "text/html" } })) as typeof fetch;
    expect(await googleEmailMatch(lead as never, { apiKey: "k", fetchFn: f })).toEqual({ email: "doej@miamioh.edu", outcome: "found" });
    expect(await googleEmailMatch(lead as never, { apiKey: "k", fetchFn: f, pageReads: 0 })).toEqual({ outcome: "none" });
  });
});
