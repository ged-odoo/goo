import { describe, expect, it } from "vitest";
import { taskClosed } from "../../src/reviews_screen/cells.ts";
import type { MergebotView } from "../../src/reviews_screen/cells.ts";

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
