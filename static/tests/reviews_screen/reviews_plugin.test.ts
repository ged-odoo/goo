import { describe, expect, it, vi, beforeEach } from "vitest";
import { ReviewsPlugin } from "../../src/reviews_screen/reviews_plugin.ts";
import type { ReviewEntry } from "../../src/core/config.ts";
import { NO_MANAGER } from "../helpers/plugin.ts";
import { cacheGet, cachePut } from "../../src/core/idb.ts";

// ReviewsPlugin has no usePlugin() dependencies at all — constructible directly,
// no harness needed (see static/tests/helpers/plugin_harness.ts's header).
function makePlugin() {
  return new ReviewsPlugin(NO_MANAGER);
}

// fixtures carry only the entry fields each test exercises
function fakeConfig(reviews: Partial<ReviewEntry>[] = []) {
  return { config: { reviews: reviews as ReviewEntry[] }, updateConfig: vi.fn() };
}

// the fetch replies below are partial Responses: postJSON reads only ok/status/json()

describe("ReviewsPlugin.loadPrInfo", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  it("re-asks a cached open PR once per session, a cached closed one only on force", async () => {
    await cachePut("oo-reviews-pr-info", {
      "odoo/odoo#1": { github: "odoo/odoo", number: 1, state: "open", title: "old" },
      "odoo/odoo#2": { github: "odoo/odoo", number: 2, state: "closed" },
    });
    const plugin = makePlugin();
    plugin.setup();
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ prs: [{ github: "odoo/odoo", number: 1, title: "new" }] }),
    } as Response);
    const pairs = [
      { github: "odoo/odoo", number: 1 },
      { github: "odoo/odoo", number: 2 },
    ];
    await plugin.loadPrInfo(pairs);
    await plugin.loadPrInfo(pairs);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string).prs).toEqual([pairs[0]]);
    expect(plugin.prInfo()["odoo/odoo#1"].title).toBe("new");
    const cached = await cacheGet<Record<string, { title?: string }>>("oo-reviews-pr-info");
    expect(cached!["odoo/odoo#1"].title).toBe("new");
    await plugin.loadPrInfo(pairs, true);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string).prs).toEqual(pairs);
  });

  it("force=true re-asks an already-held pair", async () => {
    const plugin = makePlugin();
    plugin.prInfo.set({ "odoo/odoo#1": { github: "odoo/odoo", number: 1, title: "old" } });
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ prs: [{ github: "odoo/odoo", number: 1, title: "new" }] }),
    } as Response);
    await plugin.loadPrInfo([{ github: "odoo/odoo", number: 1 }], true);
    expect(plugin.prInfo()["odoo/odoo#1"].title).toBe("new");
  });

  it("records the fetch error on failure", async () => {
    const plugin = makePlugin();
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "boom" }),
    } as Response);
    await plugin.loadPrInfo([{ github: "odoo/odoo", number: 1 }]);
    expect(plugin.error()).toBe("boom");
  });
});

describe("ReviewsPlugin.fetchOne", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  it("fetches and returns a not-yet-held pair", async () => {
    const plugin = makePlugin();
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ prs: [{ github: "odoo/odoo", number: 1, title: "t" }] }),
    } as Response);
    const pr = await plugin.fetchOne({ github: "odoo/odoo", number: 1 });
    expect(pr?.title).toBe("t");
  });

  it("returns null if the fetch never populated that key", async () => {
    const plugin = makePlugin();
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ prs: [] }) } as Response);
    expect(await plugin.fetchOne({ github: "odoo/odoo", number: 1 })).toBeNull();
  });
});

describe("ReviewsPlugin.findSiblings", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  it("returns [] immediately for an empty branch list, without fetching", async () => {
    const plugin = makePlugin();
    expect(await plugin.findSiblings([])).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns [] on failure rather than throwing", async () => {
    const plugin = makePlugin();
    vi.mocked(fetch).mockRejectedValue(new Error("network down"));
    expect(await plugin.findSiblings([{ github: "odoo/odoo", branch: "master-x" }])).toEqual([]);
  });

  it("seeds prInfo with the found PRs as a side effect", async () => {
    const plugin = makePlugin();
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ prs: [{ github: "odoo/odoo", number: 1 }] }),
    } as Response);
    const prs = await plugin.findSiblings([{ github: "odoo/odoo", branch: "master-x" }]);
    expect(prs).toHaveLength(1);
    expect(plugin.prInfo()["odoo/odoo#1"]).toEqual({ github: "odoo/odoo", number: 1 });
  });
});

describe("ReviewsPlugin.track/untrack", () => {
  it("track adds a new pair to the front and returns true", () => {
    const plugin = makePlugin();
    const config = fakeConfig([{ id: "odoo/odoo#1", github: "odoo/odoo", number: 1 }]);
    const ok = plugin.track(config, "odoo/odoo", 2);
    expect(ok).toBe(true);
    expect(config.updateConfig).toHaveBeenCalledWith({
      reviews: [
        { id: "odoo/odoo#2", github: "odoo/odoo", number: 2 },
        { id: "odoo/odoo#1", github: "odoo/odoo", number: 1 },
      ],
    });
  });

  it("track is a no-op (returns false) for an already-tracked pair", () => {
    const plugin = makePlugin();
    const config = fakeConfig([{ id: "odoo/odoo#1", github: "odoo/odoo", number: 1 }]);
    expect(plugin.track(config, "odoo/odoo", 1)).toBe(false);
    expect(config.updateConfig).not.toHaveBeenCalled();
  });

  it("untrack removes exactly the given id", () => {
    const plugin = makePlugin();
    const config = fakeConfig([{ id: "a" }, { id: "b" }]);
    plugin.untrack(config, "a");
    expect(config.updateConfig).toHaveBeenCalledWith({ reviews: [{ id: "b" }] });
  });

  it("untrackMany removes every id in the set in one write", () => {
    const plugin = makePlugin();
    const config = fakeConfig([{ id: "a" }, { id: "b" }, { id: "c" }]);
    plugin.untrackMany(config, ["a", "c"]);
    expect(config.updateConfig).toHaveBeenCalledWith({ reviews: [{ id: "b" }] });
  });
});

describe("ReviewsPlugin.toggleImportant", () => {
  it("flags every id in the group when none are currently flagged", () => {
    const plugin = makePlugin();
    const config = fakeConfig([
      { id: "a", important: false },
      { id: "b", important: false },
    ]);
    plugin.toggleImportant(config, ["a", "b"]);
    expect(config.updateConfig).toHaveBeenCalledWith({
      reviews: [
        { id: "a", important: true },
        { id: "b", important: true },
      ],
    });
  });

  it("clears every id in the group when at least one is already flagged", () => {
    const plugin = makePlugin();
    const config = fakeConfig([
      { id: "a", important: true },
      { id: "b", important: false },
    ]);
    plugin.toggleImportant(config, ["a", "b"]);
    expect(config.updateConfig).toHaveBeenCalledWith({
      reviews: [
        { id: "a", important: false },
        { id: "b", important: false },
      ],
    });
  });
});
