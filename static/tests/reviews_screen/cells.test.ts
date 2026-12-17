import { describe, expect, it } from "vitest";
import { isMerged, statusKey, taskClosed } from "../../src/reviews_screen/cells.ts";
import type { MergebotView } from "../../src/reviews_screen/cells.ts";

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

describe("taskClosed", () => {
  function fakeCode(
    mergebot: Record<string, string>,
    mbForwardPorts: ReturnType<MergebotView["mbForwardPorts"]>,
  ): MergebotView {
    return { mergebot: () => mergebot, mbForwardPorts: () => mbForwardPorts };
  }

  it("false if any row itself is still open", () => {
    const rows = [
      { github: "odoo/odoo", number: 1, state: "open" },
      { github: "odoo/enterprise", number: 2, state: "closed" },
    ];
    expect(taskClosed(rows, fakeCode({ "odoo/enterprise#2": "closed" }, {}))).toBe(false);
  });

  it("true for a row closed unmerged, whatever its forward-port matrix lists", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "closed" }];
    const mbForwardPorts = { "odoo/odoo#1": [{ branch: "18.0", cells: [] }] };
    expect(taskClosed(rows, fakeCode({ "odoo/odoo#1": "closed" }, mbForwardPorts))).toBe(true);
  });

  it("true if merged with no forward ports", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "merged" }];
    expect(taskClosed(rows, fakeCode({}, {}))).toBe(true);
  });

  it("false if a forward port has no pull opened yet", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "merged" }];
    const mbForwardPorts = { "odoo/odoo#1": [{ branch: "18.0", cells: [] }] };
    expect(taskClosed(rows, fakeCode({}, mbForwardPorts))).toBe(false);
  });

  it("false if a forward port's pull isn't itself merged", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "merged" }];
    const mbForwardPorts = {
      "odoo/odoo#1": [{ branch: "18.0", cells: [{ pulls: [{ github: "odoo/odoo", number: 2 }] }] }],
    };
    const mergebot = { "odoo/odoo#2": "open" };
    expect(taskClosed(rows, fakeCode(mergebot, mbForwardPorts))).toBe(false);
  });

  it("doesn't wait for a forward port closed unmerged", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "merged" }];
    const pulls = (status: string) => [
      { github: "odoo/odoo", number: 2, status },
      { github: "odoo/enterprise", number: 3, status: "closed" },
    ];
    const ports = (status: string) => ({
      "odoo/odoo#1": [{ branch: "18.0", cells: [{ pulls: pulls(status) }] }],
    });
    expect(taskClosed(rows, fakeCode({}, ports("merged at 2026-12-17")))).toBe(true);
    expect(taskClosed(rows, fakeCode({}, ports("approved, is not ready")))).toBe(false);
  });

  it("true when every row and every forward-port pull is merged", () => {
    const rows = [{ github: "odoo/odoo", number: 1, state: "merged" }];
    const mbForwardPorts = {
      "odoo/odoo#1": [{ branch: "18.0", cells: [{ pulls: [{ github: "odoo/odoo", number: 2 }] }] }],
    };
    const mergebot = { "odoo/odoo#2": "merged" };
    expect(taskClosed(rows, fakeCode(mergebot, mbForwardPorts))).toBe(true);
  });
});
