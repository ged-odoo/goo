// Hash-based section routing.

import { visibleNav } from "./common.ts";
import { SECTIONS } from "./config.ts";
import { ConfigPlugin } from "./config_plugin.ts";

import { Plugin, computed, signal, usePlugin } from "@odoo/owl";

// retired section ids → their successor (stale bookmarks/links keep working)
// retired sections redirect: old bookmarks/bundles keep working
const ALIASES: Record<string, string> = {
  dashboard: "workspaces", // the monitoring grid retired; Workspaces is the home screen
  worktree: "workspaces",
  server: "workspaces", // the loaded workspace's Server-logs tab superseded it
  code: "workspaces", // the repo sync strip moved to the workspace's Code tab
  targets: "config", // template management lives on the Configuration screen
  templates: "config",
  tests: "workspaces",
  assets: "workspaces",
  addons: "workspaces",
  prs: "branches", // the PRs screen merged into "Branches & PRs"
  reviews: "branches", // the PR review feature retired; same merged screen
};

export class RouterPlugin extends Plugin {
  static sequence = 1;
  config = usePlugin(ConfigPlugin);
  _hashSection = signal(this._fromHash());
  // an empty or unknown hash opens the first tab of the sidebar
  section = computed(() => this._hashSection() || visibleNav(this.config.config.tabs)[0].id);
  setup(): void {
    window.addEventListener("hashchange", () => this._hashSection.set(this._fromHash()));
  }

  // the section the hash names, "" when it names none
  _fromHash(): string {
    const raw = location.hash.replace("#", "");
    const s = ALIASES[raw] || raw;
    return SECTIONS.includes(s) ? s : "";
  }

  go(section: string): void {
    location.hash = section;
  }
}
