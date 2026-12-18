import { describe, expect, it } from "vitest";
import { isMerged, statusKey, versionRank } from "../../src/core/pr_list.ts";

describe("isMerged", () => {
  it("is true when mergebot's own scraped state says merged, even if GitHub state doesn't", () => {
    // mergebot pushes+closes rather than using GitHub's merge button, so GitHub's
    // row.state stays "closed" for an actually-merged PR — mbState is authoritative
    expect(isMerged({ state: "closed" }, "merged")).toBe(true);
  });

  it("is true when GitHub's own state says merged (rare hand-merge fallback)", () => {
    expect(isMerged({ state: "merged" }, "")).toBe(true);
  });

  it("is false otherwise", () => {
    expect(isMerged({ state: "open" }, "")).toBe(false);
    expect(isMerged({ state: "closed" }, "")).toBe(false);
  });
});

describe("statusKey", () => {
  it("merged outranks everything, including an r+'d mbState", () => {
    // mbIsRPlus(mbState="merged", ...) is also true, so merged must be checked first
    expect(statusKey({ state: "open" }, "merged", "")).toBe("merged");
  });

  it("closed when mergebot says closed, not on GitHub's word alone", () => {
    expect(statusKey({ state: "closed", reviewStatus: "to_review" }, "closed", "")).toBe("closed");
    expect(statusKey({ state: "closed" }, "merged", "")).toBe("merged");
    expect(statusKey({ state: "closed" }, "", "")).toBe("to_review");
  });

  it("staged when mergebot has the PR in a staging", () => {
    expect(statusKey({ state: "open" }, "staged", "")).toBe("staged");
    expect(statusKey({ state: "open" }, "staging", "")).toBe("staged");
  });

  it("error when the PR's staging failed, though it was r+'d", () => {
    expect(statusKey({ state: "open" }, "error", "")).toBe("error");
  });

  it("rplus when mbState is r+'d and not itself a review request", () => {
    expect(statusKey({ state: "open" }, "approved", "")).toBe("rplus");
  });

  it("not rplus when mbDetail mentions a review request", () => {
    expect(statusKey({ state: "open" }, "approved", "review requested from @bob")).toBe(
      "to_review",
    );
  });

  it("reviewed when reviewStatus says reviewed and not merged/rplus", () => {
    expect(statusKey({ state: "open", reviewStatus: "reviewed" }, "", "")).toBe("reviewed");
  });

  it("commented when reviewStatus says commented and not merged/rplus", () => {
    expect(statusKey({ state: "open", reviewStatus: "commented" }, "", "")).toBe("commented");
  });

  it("falls back to to_review", () => {
    expect(statusKey({ state: "open", reviewStatus: "to_review" }, "", "")).toBe("to_review");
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
