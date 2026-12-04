import { describe, expect, it } from "vitest";
import { parsePrRef, versionRank } from "../../src/reviews_screen/reviews.ts";

describe("parsePrRef", () => {
  it("parses a full GitHub PR URL", () => {
    expect(parsePrRef("https://github.com/odoo/odoo/pull/12345")).toEqual({
      github: "odoo/odoo",
      number: 12345,
    });
  });

  it("parses the owner/repo#123 shorthand", () => {
    expect(parsePrRef("odoo/odoo#12345")).toEqual({ github: "odoo/odoo", number: 12345 });
  });

  it("trims surrounding whitespace for the shorthand form", () => {
    expect(parsePrRef("  odoo/odoo#12345  ")).toEqual({ github: "odoo/odoo", number: 12345 });
  });

  it("returns null for unrecognized text", () => {
    expect(parsePrRef("not a pr reference")).toBeNull();
    expect(parsePrRef("")).toBeNull();
  });

  it("returns null for a URL missing the pull number", () => {
    expect(parsePrRef("https://github.com/odoo/odoo")).toBeNull();
  });
});

describe("versionRank", () => {
  it("orders stable and saas versions, then master, then other or unknown branches", () => {
    const versions = ["", "main", "master", "20.0", "saas-19.4", "19.0", "saas-18.1", "18.0"];
    expect([...versions].sort((a, b) => versionRank(a) - versionRank(b))).toEqual([
      "18.0",
      "saas-18.1",
      "19.0",
      "saas-19.4",
      "20.0",
      "master",
      "main",
      "",
    ]);
  });
});
