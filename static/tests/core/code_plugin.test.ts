import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { CodePlugin } from "../../src/core/code_plugin.ts";
import { ConfigPlugin } from "../../src/core/config_plugin.ts";
import { EventLogPlugin } from "../../src/core/event_log_plugin.ts";
import { DialogPlugin } from "../../src/core/dialog_plugin.ts";
import { StorePlugin } from "../../src/core/store_plugin.ts";
import { PullRequest } from "../../src/core/models.ts";
import { cacheGet, cachePut } from "../../src/core/idb.ts";
import { createPluginHarness } from "../helpers/plugin_harness.ts";
import type { RepoConfig } from "../../src/core/config.ts";
import type { BranchInfo, RunbotBranchStatus } from "../../src/core/observed_models.ts";
import { NO_MANAGER } from "../helpers/plugin.ts";

const PRS_CACHE_KEY = "oo-prs-cache";

// a branch fixture carrying only the fields a test is about
const branch = (b: Partial<BranchInfo>) => b as BranchInfo;

// a runbot status fixture
const runbotStatus = (result: string): RunbotBranchStatus => ({ result, running: false, url: "" });

// the stubbed fetch() answering every call with a 200 + `body`
function respondWith(body: unknown) {
  // postJSON reads only `ok` and `json()` off the Response
  vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => body } as Response);
}

function makeConfig(repos: Partial<RepoConfig>[]) {
  return { config: { repos }, repoByGithub: () => undefined };
}

// CodePlugin has real, non-trivial state-machine logic of its own (dedup,
// grouping/sorting, cache read/write); its siblings (StorePlugin excepted — used
// for real, it's cheap and pure in-memory state) are faked to isolate that logic
// from GitHubService/MergebotService/RunbotService, which already have their own
// backend-side test coverage.
function makePlugin(repos: Partial<RepoConfig>[] = [{ id: "community", github: "odoo/odoo" }]) {
  const store = new StorePlugin(NO_MANAGER);
  const eventLog = { add: vi.fn() };
  const dialogs = { open: vi.fn(), error: vi.fn() };
  const config = makeConfig(repos);
  const harness = createPluginHarness([
    [ConfigPlugin, config],
    [StorePlugin, store],
    [EventLogPlugin, eventLog],
    [DialogPlugin, dialogs],
  ]);
  const plugin = harness.start(CodePlugin);
  return { plugin, store, eventLog, dialogs, config };
}

describe("CodePlugin._groups", () => {
  it("sorts base branches last, then by most-recent activity", () => {
    const { plugin, store } = makePlugin();
    store.mergeRepoStatus(
      [
        {
          id: "community",
          current: "master",
          branches: [
            branch({ name: "master", date: "2020-01-01T00:00:00Z", remote: true }),
            branch({ name: "feature-old", date: "2020-01-01T00:00:00Z", remote: true }),
            branch({ name: "feature-new", date: "2024-01-01T00:00:00Z", remote: true }),
          ],
        },
      ],
      1,
      { authoritative: true },
    );
    const branches = plugin.groups().list.map((g) => g.branch);
    expect(branches).toEqual(["feature-new", "feature-old", "master"]);
  });

  it("picks the open PR over a closed one, and the most recently updated among opens", () => {
    const { plugin, store } = makePlugin();
    store.mergeRepoStatus(
      [{ id: "community", branches: [branch({ name: "feature", date: "2024-01-01T00:00:00Z" })] }],
      1,
      { authoritative: true },
    );
    store.mergePrRepos(
      [
        {
          id: "community",
          prs: [
            PullRequest.from({
              github: "odoo/odoo",
              number: 1,
              branch: "feature",
              state: "closed",
              updated_at: "2024-06-01T00:00:00Z",
            }),
            PullRequest.from({
              github: "odoo/odoo",
              number: 2,
              branch: "feature",
              state: "open",
              updated_at: "2024-01-01T00:00:00Z",
            }),
          ],
        },
      ],
      1,
      new Set(["community"]),
    );
    const pr = plugin.groups().prIndex["community:feature"];
    expect(pr.number).toBe(2);
    expect(plugin.groups().prsIndex["community:feature"]).toHaveLength(2);
  });

  it("a head-ref PR lookup never shadows an authored PR on the same branch", () => {
    const { plugin, store } = makePlugin();
    store.mergeRepoStatus(
      [{ id: "community", branches: [branch({ name: "feature", date: "2024-01-01T00:00:00Z" })] }],
      1,
      { authoritative: true },
    );
    store.mergePrRepos(
      [
        {
          id: "community",
          prs: [
            PullRequest.from({
              github: "odoo/odoo",
              number: 1,
              branch: "feature",
              state: "open",
            }),
          ],
        },
      ],
      1,
      new Set(["community"]),
    );
    plugin.headPrs.set({
      "community:feature": PullRequest.from({
        github: "odoo/odoo",
        number: 99,
        branch: "feature",
      }),
    });
    expect(plugin.groups().prIndex["community:feature"].number).toBe(1);
  });
});

describe("CodePlugin setup() — instant paint from the cache", () => {
  it("keeps each cached repo's resolved push fork, so the PR-create link targets it on reload", async () => {
    // what load() writes: the store's own repoStatusList() rows (camelCase pushGithub)
    await cachePut(PRS_CACHE_KEY, {
      at: 123,
      branchRepos: [{ id: "community", current: "feat", branches: [], pushGithub: "me/odoo" }],
    });
    const { plugin } = makePlugin();
    await plugin._hydrated;
    expect(plugin.groups().pushGithubByRepo.community).toBe("me/odoo");
    expect(plugin.at()).toBe(123);
  });

  it("paints nothing from an incomplete snapshot", async () => {
    await cachePut(PRS_CACHE_KEY, { at: 0 });
    const { plugin } = makePlugin();
    await plugin._hydrated;
    expect(plugin.store.repoStatusList()).toEqual([]);
  });
});

describe("CodePlugin._widenScope", () => {
  it("true absorbs anything", () => {
    const { plugin } = makePlugin();
    expect(plugin._widenScope(true, new Set(["a"]))).toBe(true);
    expect(plugin._widenScope(new Set(["a"]), true)).toBe(true);
  });

  it("null/undefined falls back to the other side", () => {
    const { plugin } = makePlugin();
    const s = new Set(["a"]);
    expect(plugin._widenScope(null, s)).toBe(s);
    expect(plugin._widenScope(s, null)).toBe(s);
  });

  it("two sets union rather than replace", () => {
    const { plugin } = makePlugin();
    const widened = plugin._widenScope(new Set(["a"]), new Set(["b"]));
    expect([...(widened as Set<string>)].sort()).toEqual(["a", "b"]);
  });
});

describe("CodePlugin.workspaceRefreshedAt", () => {
  it("returns 0 for an empty id set", () => {
    const { plugin } = makePlugin();
    expect(plugin.workspaceRefreshedAt(new Set())).toBe(0);
  });

  it("returns 0 when a repo's branch state was never fetched", () => {
    const { plugin } = makePlugin();
    expect(plugin.workspaceRefreshedAt(new Set(["community"]))).toBe(0);
  });

  it("requires both branch AND pr freshness for a github-backed repo", () => {
    const { plugin, store } = makePlugin();
    store.mergeRepoStatus([{ id: "community", branches: [] }], 100, { authoritative: true });
    // branches fetched (at=100) but PRs never fetched -> still 0
    expect(plugin.workspaceRefreshedAt(new Set(["community"]))).toBe(0);
    store.mergePrRepos([{ id: "community", prs: [] }], 200, new Set(["community"]));
    // the OLDER of the two stamps wins (a workspace is as fresh as its oldest piece)
    expect(plugin.workspaceRefreshedAt(new Set(["community"]))).toBe(100);
  });

  it("a repo with no github slug only needs branch freshness", () => {
    const { plugin, store } = makePlugin([{ id: "no-gh" }]);
    store.mergeRepoStatus([{ id: "no-gh", branches: [] }], 50, { authoritative: true });
    expect(plugin.workspaceRefreshedAt(new Set(["no-gh"]))).toBe(50);
  });
});

describe("CodePlugin repo-working bookkeeping", () => {
  it("counts overlapping operations per repo and only clears at zero", () => {
    const { plugin } = makePlugin();
    expect(plugin.repoWorking("community")).toBe(false);
    plugin._beginWork(["community"]);
    plugin._beginWork(["community"]);
    expect(plugin.repoWorking("community")).toBe(true);
    plugin._endWork(["community"]);
    expect(plugin.repoWorking("community")).toBe(true); // one still in flight
    plugin._endWork(["community"]);
    expect(plugin.repoWorking("community")).toBe(false);
  });
});

describe("CodePlugin.reposWithGithub / isExternalRepo", () => {
  it("falls back to DEFAULT_CONFIG's github slug when a repo doesn't set its own", () => {
    const { plugin } = makePlugin([{ id: "community" }]);
    expect(plugin.reposWithGithub()[0].github).toBe("odoo/odoo");
  });

  it("an explicit github slug is never overridden by the default", () => {
    const { plugin } = makePlugin([{ id: "community", github: "mine/fork" }]);
    expect(plugin.reposWithGithub()[0].github).toBe("mine/fork");
  });

  it("flags a repo external only when configured as such", () => {
    const { plugin } = makePlugin([{ id: "owl", github: "odoo/owl", external: true }]);
    expect(plugin.isExternalRepo("odoo/owl")).toBe(true);
    expect(plugin.isExternalRepo("odoo/odoo")).toBe(false);
    expect(plugin.isExternalRepo("")).toBe(false);
  });
});

describe("CodePlugin.loadMergebot dedup", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  it("shows cached states at once, re-asks an open PR's once per session, never a merged one's", async () => {
    await cachePut("oo-mergebot-cache", {
      states: { "odoo/odoo#1": "approved", "odoo/odoo#2": "merged" },
      details: {},
      forwardPorts: { "odoo/odoo#1": [], "odoo/odoo#2": [] },
    });
    const { plugin } = makePlugin();
    respondWith({ states: { "odoo/odoo#1": "staged" }, details: {}, forward_ports: {} });
    const prs = [
      { github: "odoo/odoo", number: 1 },
      { github: "odoo/odoo", number: 2 },
    ];
    const load = plugin.loadMergebot(prs);
    await plugin._hydrated;
    expect(plugin.mergebot()).toEqual({ "odoo/odoo#1": "approved", "odoo/odoo#2": "merged" });
    await load;
    await plugin.loadMergebot(prs);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string).prs).toEqual([prs[0]]);
    expect(plugin.mergebot()["odoo/odoo#1"]).toBe("staged");
    const cached = await cacheGet<{ states: Record<string, string> }>("oo-mergebot-cache");
    expect(cached!.states).toEqual({ "odoo/odoo#1": "staged", "odoo/odoo#2": "merged" });
  });

  it("fetches an unknown PR and merges the result into the store", async () => {
    const { plugin } = makePlugin();
    respondWith({ states: { "odoo/odoo#1": "approved" }, details: {} });
    await plugin.loadMergebot([{ github: "odoo/odoo", number: 1 }]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(plugin.mergebot()["odoo/odoo#1"]).toBe("approved");
  });

  it("never pins a blank state — a scrape that returns nothing stays re-askable", async () => {
    const { plugin } = makePlugin();
    respondWith({ states: { "odoo/odoo#1": "" } });
    await plugin.loadMergebot([{ github: "odoo/odoo", number: 1 }]);
    expect("odoo/odoo#1" in plugin.mergebot()).toBe(false);
  });

  it("an armed one-shot refresh re-asks a PR even though it's already held", async () => {
    const { plugin, store } = makePlugin();
    store.mergeMergebot({ "odoo/odoo#1": "approved" }, {}, { "odoo/odoo#1": [] });
    respondWith({ states: { "odoo/odoo#1": "merged" }, details: {} });
    plugin._mbRefresh = new Set(["odoo/odoo#1"]);
    await plugin.loadMergebot([{ github: "odoo/odoo", number: 1 }]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(plugin.mergebot()["odoo/odoo#1"]).toBe("merged");
    // the scope is consumed by the batch it armed
    expect(plugin._mbRefresh).toBeNull();
  });
});

describe("CodePlugin.loadRunbot dedup", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  it("doesn't re-fetch a branch whose runbot status is already held", async () => {
    const { plugin, store } = makePlugin();
    store.mergeRunbot({ master: runbotStatus("success") });
    await plugin.loadRunbot(["master"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches an unknown branch and merges the result", async () => {
    const { plugin } = makePlugin();
    respondWith({ states: { master: runbotStatus("success") } });
    await plugin.loadRunbot(["master"]);
    expect(plugin.runbot().master).toEqual(runbotStatus("success"));
  });
});
