import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import { guessCollege, resetCollegeCache, splitUniversity } from "../../src/core/college.js";
import { addCollegeToFile } from "../../src/core/leads-xlsx.js";

describe("college / school, free", () => {
  afterEach(() => resetCollegeCache());

  it("splits a university text that already names the college", () => {
    expect(splitUniversity("The Ohio State University Fisher College of Business")).toEqual({ university: "The Ohio State University", college: "Fisher College of Business" });
    expect(splitUniversity("University of Cincinnati Carl H. Lindner College of Business")).toEqual({ university: "University of Cincinnati", college: "Carl H. Lindner College of Business" });
    expect(splitUniversity("Ohio University College of Business")).toEqual({ university: "Ohio University", college: "College of Business" });
    expect(splitUniversity("University of Texas at Austin")).toEqual({ university: "University of Texas at Austin", college: "" });
  });

  it("reads the title, then engineering, then the known business school; else says check", () => {
    expect(guessCollege("Miami University", "Professor, Farmer School of Business").college).toBe("Farmer School of Business");
    expect(guessCollege("The Ohio State University", "Professor of Practice, Integrated Systems Engineering")).toMatchObject({ college: "College of Engineering (check)" });
    expect(guessCollege("Texas A&M University", "Instructional Associate Professor", "Supply Chain Management")).toMatchObject({ college: "Mays Business School", source: "business school of this university" });
    expect(guessCollege("Unknown State University", "Professor of Accounting")).toMatchObject({ college: "", source: "check the profile" });
    expect(guessCollege("Miami University", "Adjunct Professor")).toMatchObject({ college: "" });
  });

  it("reads \"University's\" and short school names in the title", () => {
    expect(guessCollege("Ohio State University's Fisher College of Business", "Professor at Ohio State"))
      .toMatchObject({ university: "Ohio State University", college: "Fisher College of Business", source: "from the profile" });
    expect(guessCollege("The University of Texas at", "Associate Professor at McCombs ..."))
      .toMatchObject({ university: "The University of Texas at Austin", college: "McCombs School of Business", source: "school named in the title" });
    expect(guessCollege("Kent State University", "Visiting Professor, formerly at Wharton")).toMatchObject({ college: "" });
  });

  it("uses your own list in data/business-schools.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "bs-"));
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data", "business-schools.json"), JSON.stringify({ "Purdue University": "Daniels School of Business" }));
    const cwd = process.cwd();
    try { process.chdir(dir); resetCollegeCache(); expect(guessCollege("Purdue University", "Professor of Accounting").college).toBe("Daniels School of Business"); }
    finally { process.chdir(cwd); }
  });

  it("add-college writes <name>-college.xlsx with the two new columns after University", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-"));
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet("Leads");
    ws.addRow(["Subject", "Name", "Title", "University", "Email"]);
    ws.addRow(["Accounting", "Ann Doe", "Professor of Accounting", "Kent State University", "ann@kent.edu"]);
    ws.addRow(["", "Bob Roe", "Professor", "Somewhere College", "bob@x.edu"]);
    const f = join(dir, "faculty-3.xlsx"); await wb.xlsx.writeFile(f);
    const r = await addCollegeToFile(f);
    expect(r).toMatchObject({ out: join(dir, "faculty-3-college.xlsx"), rows: 2, found: 1 });
    const o = new ExcelJS.Workbook(); await o.xlsx.readFile(r.out);
    const s = o.worksheets[0]!;
    expect(s.getRow(1).values).toEqual([undefined, "Subject", "Name", "Title", "University", "College / School", "College source", "Email"]);
    expect(s.getRow(2).getCell(5).value).toBe("Ambassador Crawford College of Business and Entrepreneurship");
    expect(s.getRow(2).getCell(7).value).toBe("ann@kent.edu");
    await expect(addCollegeToFile(r.out)).rejects.toThrow(/already has/);
  });
});
