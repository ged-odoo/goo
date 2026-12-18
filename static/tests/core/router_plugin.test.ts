import { describe, expect, it } from "vitest";
import type { TabConfig } from "../../src/core/config.ts";
import { ConfigPlugin } from "../../src/core/config_plugin.ts";
import { RouterPlugin } from "../../src/core/router_plugin.ts";
import { createPluginHarness } from "../helpers/plugin_harness.ts";

// a router over a config holding these sidebar tabs (the only part of it read)
function router(tabs?: TabConfig[]) {
  return createPluginHarness([[ConfigPlugin, { config: { tabs } }]]).start(RouterPlugin);
}

describe("RouterPlugin's hash -> section resolution", () => {
  it("maps a retired section id through ALIASES to its successor", () => {
    location.hash = "#prs";
    expect(router().section()).toBe("branches");
    location.hash = "#reviews";
    expect(router().section()).toBe("branches");
    location.hash = "#dashboard";
    expect(router().section()).toBe("workspaces");
    location.hash = "#targets";
    expect(router().section()).toBe("config");
  });

  it("passes through a valid, non-aliased section id unchanged", () => {
    location.hash = "#databases";
    expect(router().section()).toBe("databases");
  });

  it("falls back to the first sidebar tab for an unknown or empty hash", () => {
    location.hash = "#not-a-real-section";
    expect(router().section()).toBe("workspaces");
    location.hash = "";
    expect(router().section()).toBe("workspaces");
    // reordered: the first visible tab, skipping hidden ones
    const tabs = [
      { id: "workspaces", visible: false },
      { id: "databases", visible: true },
      { id: "branches", visible: true },
    ];
    expect(router(tabs).section()).toBe("databases");
    location.hash = "#not-a-real-section";
    expect(router(tabs).section()).toBe("databases");
  });
});
