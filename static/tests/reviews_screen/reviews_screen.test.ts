import { afterEach, describe, expect, it, vi } from "vitest";
import { mountApp, type MountedApp, type Route } from "../helpers/app.ts";
import {
  MERGEBOT,
  REVIEWS,
  REVIEW_ROUTES,
  mergebotRoute,
  prWire,
} from "../helpers/reviews_fixtures.ts";
import type { Config } from "../../src/core/config.ts";

let app: MountedApp;
afterEach(() => app?.destroy());

const mount = (routes: Record<string, Route> = {}, config: Partial<Config> = {}) =>
  mountApp({
    section: "review-queue",
    routes: { ...REVIEW_ROUTES, ...routes },
    config: { reviews: REVIEWS, ...config },
  });

const text = (el: Element | null | undefined): string => el?.textContent?.trim() ?? "";
const groupHead = (branch: string): HTMLElement =>
  [...app.root.querySelectorAll<HTMLElement>(".rl-group-head")].find(
    (h) => text(h.querySelector(".rl-group-label")) === branch,
  )!;
const groupRows = (branch: string): HTMLElement[] => [
  ...groupHead(branch).closest("tbody")!.querySelectorAll<HTMLElement>("tr.rl-row"),
];
const groupNames = (): string[] =>
  [...app.root.querySelectorAll(".rl-group-head .rl-group-label")].map(text);
const button = (root: ParentNode, label: string): HTMLButtonElement =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => text(b) === label)!;
const dialog = (): HTMLElement | null => document.querySelector(".dialog");
const menuItems = (): string[] =>
  [...document.querySelectorAll(".action-menu .dash-menu-item")].map(text);

async function click(el: HTMLElement): Promise<void> {
  el.click();
  await app.settle();
}
const clickMenu = (label: string) => click(button(document.querySelector(".action-menu")!, label));
const clickDialog = (label: string) => click(button(dialog()!, label));

async function addPr(value: string): Promise<void> {
  const input = app.root.querySelector<HTMLInputElement>(".rev-add input")!;
  input.value = value;
  input.dispatchEvent(new Event("input"));
  app.root.querySelector<HTMLFormElement>(".rev-add")!.dispatchEvent(new Event("submit"));
  await app.settle();
}

// the latest config the app persisted (the save is debounced — wait, bounded, for it)
async function savedConfig(check: (c: Config) => void): Promise<void> {
  await vi.waitFor(() => {
    const posts = app.callsTo("/api/config").filter((c) => c.method === "POST");
    check((posts.at(-1)?.body as { config: Config }).config);
  });
}

// a review workspace already tracking the 18.0-task-x task
const REVIEW_WS = {
  id: "rw1",
  name: "18.0-task-x",
  category: "review",
  checkouts: [
    { repo: "community", branch: "18.0-task-x" },
    { repo: "enterprise", branch: "18.0-task-x" },
  ],
};
const WITH_WS = { workspaces: [REVIEW_WS] } as unknown as Partial<Config>;

describe("Reviews screen — the queue", () => {
  it("groups tracked PRs by branch with their PR, status and forward-port cells", async () => {
    app = await mount();
    expect(text(app.root.querySelector("h1"))).toBe("Reviews");
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("4 PRs");
    expect(groupNames()).toEqual(["18.0-task-x", "17.0-fix-y", "ext-branch"]);

    // a multi-repo task: one row per repo, with a worst-of status rollup
    const head = groupHead("18.0-task-x");
    expect(text(head.querySelector(".dash-pr-state"))).toBe("To review");
    expect(text(head.querySelector(".rl-group-count"))).toBe("(2)");
    const [c, e] = groupRows("18.0-task-x");
    expect(text(c.querySelector("td"))).toBe("community");
    expect(c.querySelector<HTMLAnchorElement>(".pr-link")?.href).toBe(
      "https://github.com/odoo/odoo/pull/1",
    );
    expect(text(c.querySelector(".rev-pr-title"))).toBe("Title 1");
    expect(text(e.querySelector(".pr-state"))).toBe("draft");
    expect(text(e.querySelector("td:nth-child(3)"))).toBe("Reviewed");

    // merged by mergebot (GitHub says closed): badge "merged", forward ports listed
    const [merged] = groupRows("17.0-fix-y");
    expect(text(merged.querySelector(".pr-state"))).toBe("merged");
    expect(text(merged.querySelector("td:nth-child(3)"))).toBe("Merged");
    const fp = merged.querySelector<HTMLButtonElement>(".rev-fwports button")!;
    expect(text(fp)).toBe("18.0");
    expect(fp.title).toBe("odoo/odoo#30: To review");
    expect(merged.querySelector(".rev-fwports span.other")?.getAttribute("title")).toBe(
      "saas-18.1: not opened yet",
    );
    expect(groupHead("17.0-fix-y").querySelector(".rev-important.on")).not.toBeNull();

    // a repo that isn't configured shows its github slug; mergebot "ready" = r+'d
    const [ext] = groupRows("ext-branch");
    expect(text(ext.querySelector("td"))).toBe("other/lib");
    expect(text(ext.querySelector("td:nth-child(3)"))).toBe("R+'d");

    // the forward port's own status was fetched as well
    const asked = app
      .callsTo("/api/mergebot")
      .flatMap((c) => (c.body as { prs: { number: number }[] }).prs.map((p) => p.number));
    expect(asked).toContain(30);
    expect(text(app.root.querySelector(".panel-top-right .meta"))).toBe("updated just now");
  });

  it("shows placeholders while a tracked PR's info hasn't loaded", async () => {
    app = await mount({ "/api/prs/info": { prs: [] } });
    // unloaded rows group alone, by their own id
    expect(groupNames()).toContain("odoo/odoo#1");
    const [row] = groupRows("odoo/odoo#1");
    expect(text(row.querySelector(".rev-pr"))).toBe("#1…");
    expect(text(row.querySelector("td:nth-child(3)"))).toBe("—");
    // a PR GitHub doesn't return is re-asked only when other state lands, not in a loop
    expect(app.callsTo("/api/prs/info").length).toBeLessThan(5);
  });

  it("filters tasks by status (a task stays when any of its PRs matches)", async () => {
    app = await mount();
    const sel = app.root.querySelector<HTMLSelectElement>(".panel-filters select")!;
    const pick = async (v: string): Promise<void> => {
      sel.value = v;
      sel.dispatchEvent(new Event("change"));
      await app.settle();
    };
    await pick("merged");
    expect(groupNames()).toEqual(["17.0-fix-y"]);
    await pick("rplus");
    expect(groupNames()).toEqual(["ext-branch"]);
    await pick("reviewed");
    expect(groupNames()).toEqual(["18.0-task-x"]);
    await pick("to_review");
    expect(groupNames()).toEqual(["18.0-task-x"]);
    await pick("");
    expect(groupNames()).toHaveLength(3);
  });

  it("shows the empty state and a load failure", async () => {
    app = await mount({}, { reviews: [] });
    expect(text(app.root.querySelector(".br-empty"))).toBe("No PRs tracked yet — paste one above.");
    expect(app.callsTo("/api/prs/info")).toHaveLength(0);
    app.destroy();

    app = await mount({
      "/api/prs/info": () =>
        new Response(JSON.stringify({ ok: false, error: "gh: rate limited" }), { status: 500 }),
    });
    expect(text(app.root.querySelector(".br-empty"))).toContain("Failed to load:");
    expect(text(app.root.querySelector(".br-empty"))).toContain("rate limited");
  });

  it("Refresh re-asks PR info, review status and mergebot bypassing the caches", async () => {
    app = await mount();
    await click(button(app.root, "Refresh"));
    expect(app.callsTo("/api/prs/info").at(-1)?.body).toMatchObject({ refresh: true });
    expect(app.callsTo("/api/prs/review-status").at(-1)?.body).toMatchObject({ refresh: true });
    const forced = app
      .callsTo("/api/mergebot")
      .filter((c) => (c.body as { refresh: boolean }).refresh);
    expect(forced).toHaveLength(1);
  });

  it("flags a whole task as important, and unflags it", async () => {
    app = await mount();
    const flag = (): HTMLButtonElement =>
      groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".rev-important")!;
    await click(flag());
    expect(flag().classList.contains("on")).toBe(true);
    expect(flag().title).toBe("unflag as important");
    await savedConfig((c) => {
      const flagged = c.reviews.filter((r) => r.important).map((r) => r.id);
      expect(flagged.sort()).toEqual(["odoo/enterprise#2", "odoo/odoo#1", "odoo/odoo#3"]);
    });
    await click(flag());
    expect(flag().classList.contains("on")).toBe(false);
  });
});

describe("Reviews screen — adding a PR", () => {
  it("rejects text that isn't a PR reference, and an already-tracked PR", async () => {
    app = await mount();
    await addPr("not a pr");
    expect(text(app.root.querySelector(".rev-add-note"))).toBe(
      "paste a GitHub PR URL or owner/repo#123",
    );
    await addPr("odoo/odoo#1");
    expect(text(app.root.querySelector(".rev-add-note"))).toBe("already tracked");
    expect(app.root.querySelector<HTMLInputElement>(".rev-add input")!.value).toBe("");
    await addPr("   "); // blank: nothing happens
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("4 PRs");
  });

  it("tracks a pasted PR URL and picks up its sibling PR in the other repo", async () => {
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: (body as { prs: { number: number }[] }).prs.some((p) => p.number === 5)
            ? [prWire("odoo/odoo", 5, "19.0-new")]
            : [],
        }),
        "/api/prs/for-branches": { prs: [prWire("odoo/enterprise", 6, "19.0-new")] },
      },
      { reviews: [] },
    );
    await addPr("https://github.com/odoo/odoo/pull/5");
    expect(app.callsTo("/api/prs/for-branches")[0].body).toEqual({
      branches: [{ github: "odoo/enterprise", branch: "19.0-new" }],
    });
    expect(text(app.root.querySelector(".rev-add-note"))).toBe(
      'related PRs found: 1 on "19.0-new"',
    );
    expect(groupNames()).toEqual(["19.0-new"]);
    expect(groupRows("19.0-new").map((r) => text(r.querySelector(".pr-link")))).toEqual([
      "#6",
      "#5",
    ]);
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("2 PRs");
    await savedConfig((c) =>
      expect(c.reviews.map((r) => r.id)).toEqual(["odoo/enterprise#6", "odoo/odoo#5"]),
    );
  });

  it("picks up the PR mergebot links to the added one, whatever its branch", async () => {
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: (body as { prs: { number: number }[] }).prs.flatMap((p) =>
            p.number === 5
              ? [prWire("odoo/odoo", 5, "19.0-new")]
              : p.number === 6
                ? [prWire("odoo/enterprise", 6, "19.0-new-ent")]
                : [],
          ),
        }),
        "/api/prs/for-branches": { prs: [] },
        "/api/mergebot/linked": { prs: [{ github: "odoo/enterprise", number: 6 }] },
      },
      { reviews: [] },
    );
    await addPr("odoo/odoo#5");
    expect(app.callsTo("/api/mergebot/linked")[0].body).toEqual({
      github: "odoo/odoo",
      number: 5,
    });
    expect(text(app.root.querySelector(".rev-add-note"))).toBe("related PRs found: 1 on mergebot");
    await savedConfig((c) =>
      expect(c.reviews.map((r) => r.id)).toEqual(["odoo/enterprise#6", "odoo/odoo#5"]),
    );
  });

  it("tracks a pasted forward port's source PR instead", async () => {
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: (body as { prs: { number: number }[] }).prs.flatMap((p) =>
            p.number === 5 ? [prWire("odoo/odoo", 5, "18.0-new")] : [],
          ),
        }),
        "/api/prs/for-branches": { prs: [] },
        "/api/mergebot/linked": {
          source: { github: "odoo/odoo", number: 5 },
          prs: [{ github: "odoo/enterprise", number: 6 }],
        },
      },
      { reviews: [] },
    );
    await addPr("odoo/odoo#9");
    expect(app.callsTo("/api/prs/for-branches")[0].body).toEqual({
      branches: [{ github: "odoo/enterprise", branch: "18.0-new" }],
    });
    expect(text(app.root.querySelector(".rev-add-note"))).toBe(
      "tracked its source, odoo/odoo#5; related PRs found: 1 on mergebot",
    );
    await savedConfig((c) =>
      expect(c.reviews.map((r) => r.id)).toEqual(["odoo/enterprise#6", "odoo/odoo#5"]),
    );
    await addPr("odoo/odoo#9");
    expect(text(app.root.querySelector(".rev-add-note"))).toBe(
      "forward port of odoo/odoo#5, already tracked",
    );
  });

  it("auto-starts a Claude review in the task's existing review workspace", async () => {
    app = await mount(
      {
        "/api/prs/info": { prs: [prWire("odoo/enterprise", 2, "18.0-task-x")] },
        "/api/prs/for-branches": { prs: [] },
        "/api/review-prompt": { content: "Review {{branch}} in {{repos}}." },
        "/api/workspace/claude": { ok: true },
      },
      {
        reviews: [],
        auto_workspace_on_review: true,
        auto_claude_review: true,
        ...WITH_WS,
      },
    );
    await addPr("odoo/enterprise#2");
    const [send] = app.callsTo("/api/workspace/claude");
    const body = send.body as { workspace: string; prompt: string; review: boolean; cwd: string };
    expect(body.workspace).toBe("rw1");
    expect(body.review).toBe(true);
    expect(body.cwd).toBe("/home/odoo/work/community");
    expect(body.prompt).toContain("Review 18.0-task-x in community, enterprise.");
    expect(body.prompt).toContain("Score: N/100");
    // the task's review icon now spins
    expect(groupHead("18.0-task-x").querySelector(".rev-review.running")).not.toBeNull();
  });
});

describe("Reviews screen — task link", () => {
  it("links the odoo.com task a PR's branch, title or body names, per task", async () => {
    const prs = [
      prWire("odoo/odoo", 1, "18.0-task-x", { body: "Fixes the crash\n\ntask-4939265" }),
      prWire("odoo/enterprise", 2, "18.0-task-x"),
      prWire("odoo/odoo", 3, "17.0-opw-1234567-fix-y"),
      prWire("other/lib", 4, "ext-branch"),
    ];
    app = await mount({ "/api/prs/info": { prs } });
    const link = (branch: string) =>
      groupHead(branch).querySelector<HTMLAnchorElement>("a.rev-task")?.href;
    expect(link("18.0-task-x")).toBe("https://www.odoo.com/odoo/all-tasks/4939265");
    expect(link("17.0-opw-1234567-fix-y")).toBe("https://www.odoo.com/odoo/all-tasks/1234567");
    expect(link("ext-branch")).toBeUndefined();
  });
});

describe("Reviews screen — external author", () => {
  it("marks a task with a PR opened from outside the organization", async () => {
    const prs = [
      prWire("odoo/odoo", 1, "18.0-task-x"),
      prWire("odoo/enterprise", 2, "18.0-task-x", { external: true }),
      prWire("odoo/odoo", 3, "17.0-fix-y"),
      prWire("other/lib", 4, "ext-branch"),
    ];
    app = await mount({ "/api/prs/info": { prs } });
    expect(groupHead("18.0-task-x").querySelector(".rev-external")).not.toBeNull();
    expect(groupHead("17.0-fix-y").querySelector(".rev-external")).toBeNull();
  });

  it("hides the tasks with an external PR when External is unchecked", async () => {
    const prs = [
      prWire("odoo/odoo", 1, "18.0-task-x"),
      prWire("odoo/enterprise", 2, "18.0-task-x", { external: true }),
      prWire("odoo/odoo", 3, "17.0-fix-y"),
      prWire("other/lib", 4, "ext-branch"),
    ];
    app = await mount({ "/api/prs/info": { prs } });
    const box = app.root.querySelector<HTMLInputElement>(".rev-chk input")!;
    const count = () => text(app.root.querySelector(".panel-inline-actions .sub"));
    expect(count()).toBe("4 PRs");
    await click(box);
    expect(groupNames()).toEqual(["17.0-fix-y", "ext-branch"]);
    expect(count()).toBe("2 PRs");
    await click(box);
    expect(groupNames()).toEqual(["18.0-task-x", "17.0-fix-y", "ext-branch"]);
    expect(count()).toBe("4 PRs");
  });
});

describe("Reviews screen — task stage", () => {
  const prs = [
    prWire("odoo/odoo", 1, "18.0-task-x", { body: "task-4939265" }),
    prWire("odoo/enterprise", 2, "18.0-task-x", { body: "opw-1234567" }),
    prWire("odoo/odoo", 3, "17.0-fix-y"),
    prWire("other/lib", 4, "ext-branch"),
  ];
  const tasksRoute = (body: unknown) => ({
    ok: true,
    tasks: Object.fromEntries(
      (body as { ids: number[] }).ids.map((id) => [
        id,
        { name: `Task ${id}`, stage: "In Progress" },
      ]),
    ),
  });
  // the Task pills that carry a stage ("Odoo: <stage>"), not the plain "Odoo task" ones
  const stages = () =>
    [...app.root.querySelectorAll(".rl-group-head a.rev-task")]
      .map((e) => text(e).replace("↗", ""))
      .filter((label) => label.startsWith("Odoo: "));

  it("shows the stage of every named task, read in one request", async () => {
    app = await mount({ "/api/prs/info": { prs }, "/api/tasks": tasksRoute }, { odoo_tasks: true });
    await vi.waitFor(() => expect(stages()).toEqual(["Odoo: In Progress"]));
    const calls = app.callsTo("/api/tasks");
    expect(calls).toHaveLength(1); // the whole screen's tasks leave together
    expect(calls[0].body).toEqual({ ids: [4939265] });
    const pill = app.root.querySelector<HTMLAnchorElement>(".rl-group-head a.rev-task")!;
    expect(pill.title).toContain("Task 4939265");
    expect(pill.href).toBe("https://www.odoo.com/odoo/all-tasks/4939265"); // the pill is the link
    expect(pill.classList.contains("dash-pr-state")).toBe(true); // a pill, like the Status badges
    expect(pill.classList.contains("progress")).toBe(true); // "In Progress" is coloured as such
    // it sits before the PR count, next to the status badge
    const count = groupHead("18.0-task-x").querySelector(".rl-group-count")!;
    expect(pill.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("caches stages in localStorage: a reload shows them with no call to odoo.com", async () => {
    app = await mount({ "/api/prs/info": { prs }, "/api/tasks": tasksRoute }, { odoo_tasks: true });
    await vi.waitFor(() => expect(stages()).toEqual(["Odoo: In Progress"]));
    app.destroy();

    // no "/api/tasks" route at all this time: mountApp fails the test if anything calls it
    app = await mount({ "/api/prs/info": { prs } }, { odoo_tasks: true });
    await vi.waitFor(() => expect(stages()).toEqual(["Odoo: In Progress"]));
  });

  it("Refresh re-reads the stages", async () => {
    app = await mount({ "/api/prs/info": { prs }, "/api/tasks": tasksRoute }, { odoo_tasks: true });
    await vi.waitFor(() => expect(stages()).toEqual(["Odoo: In Progress"]));
    await click(button(app.root, "Refresh"));
    expect(app.callsTo("/api/tasks").at(-1)?.body).toEqual({ ids: [4939265] });
    expect(app.callsTo("/api/tasks")).toHaveLength(2);
  });

  it("asks nothing when the setting is off, and still links the task", async () => {
    app = await mount({ "/api/prs/info": { prs }, "/api/tasks": tasksRoute });
    await app.settle();
    expect(app.callsTo("/api/tasks")).toHaveLength(0);
    expect(stages()).toEqual([]);
    expect(app.root.querySelector("a.rev-task")).not.toBeNull();
  });

  it("never retries a failed request on its own, only on an explicit Refresh", async () => {
    let calls = 0;
    app = await mount(
      {
        "/api/prs/info": { prs },
        "/api/tasks": (body: unknown) =>
          ++calls === 1 ? { ok: false, tasks: {}, error: "unreachable" } : tasksRoute(body),
      },
      { odoo_tasks: true },
    );
    await vi.waitFor(() => expect(calls).toBe(1));
    await app.settle();
    expect(stages()).toEqual([]);

    // navigating away and back, however long later, never asks again on its own
    await app.navigate("todo");
    await app.navigate("review-queue");
    await app.settle();
    expect(calls).toBe(1);

    await click(button(app.root, "Refresh"));
    await vi.waitFor(() => expect(stages()).toEqual(["Odoo: In Progress"]));
    expect(calls).toBe(2);
  });

  it("flags a rejected session on the Task button and tells the event log once", async () => {
    const error = "Odoo rejected the session (expired, or you're logged out of odoo.com)";
    app = await mount(
      {
        "/api/prs/info": { prs },
        "/api/tasks": { ok: false, tasks: {}, error, session_rejected: true },
        "/api/event": { ok: true },
      },
      { odoo_tasks: true },
    );
    await vi.waitFor(() =>
      expect(text(app.root.querySelector(".rl-group-head a.rev-task"))).toBe(
        "Odoo: session expired?↗",
      ),
    );
    await app.navigate("todo");
    await app.navigate("review-queue"); // not asked again on its own — only an explicit Refresh retries it
    await app.settle();
    expect(app.callsTo("/api/tasks")).toHaveLength(1);
    await click(button(app.root, "Refresh")); // only an explicit Refresh asks again
    expect(app.callsTo("/api/tasks").length).toBeGreaterThanOrEqual(2);
    const logged = app
      .callsTo("/api/event")
      .map((c) => (c.body as { text: string }).text)
      .filter((t) => t.includes("Odoo rejected the session"));
    expect(logged).toHaveLength(1);
  });

  it("shows no stage when Odoo does not answer for the task", async () => {
    app = await mount(
      {
        "/api/prs/info": { prs },
        "/api/tasks": { ok: false, tasks: {}, error: "HTTP 401: Invalid session" },
      },
      { odoo_tasks: true },
    );
    await vi.waitFor(() => expect(app.callsTo("/api/tasks")).toHaveLength(1));
    await app.settle();
    expect(stages()).toEqual([]);
    expect(app.root.querySelector("a.rev-task")).not.toBeNull(); // the link works regardless
  });
});

describe("Reviews screen — untracking", () => {
  // every forward port merged too → the 17.0-fix-y task is fully merged
  const ALL_MERGED = mergebotRoute({
    ...MERGEBOT,
    states: { ...MERGEBOT.states, "odoo/odoo#30": "merged" },
    forward_ports: { "odoo/odoo#3": [MERGEBOT.forward_ports["odoo/odoo#3"][0]] },
  });

  it("asks before untracking an unmerged PR (cancel keeps it, confirm drops it)", async () => {
    app = await mount();
    const kebab = () => groupRows("ext-branch")[0].querySelector<HTMLButtonElement>(".dash-kebab")!;
    await click(kebab());
    expect(menuItems()).toEqual([
      "Create workspace",
      "Open on GitHub",
      "Open on mergebot",
      "Untrack",
    ]);
    await clickMenu("Untrack");
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack unmerged PR?");
    await clickDialog("Discard");
    expect(groupNames()).toContain("ext-branch");

    await click(kebab());
    await clickMenu("Untrack");
    await clickDialog("Untrack anyway");
    expect(groupNames()).not.toContain("ext-branch");
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("3 PRs");
  });

  it("untracks a fully merged task without asking, removing its review workspace", async () => {
    app = await mount({ "/api/mergebot": ALL_MERGED, "/api/workspace/remove": { ok: true } }, {
      workspaces: [{ ...REVIEW_WS, id: "rw2", name: "17.0-fix-y", location: "worktree" }],
    } as unknown as Partial<Config>);
    await click(groupHead("17.0-fix-y").querySelector<HTMLButtonElement>(".dash-kebab")!);
    expect(menuItems()).toEqual([
      "Create workspace",
      "Review",
      "Open on GitHub",
      "Open on mergebot",
      "Untrack",
    ]);
    await clickMenu("Untrack");
    expect(dialog()).toBeNull();
    expect(groupNames()).not.toContain("17.0-fix-y");
    expect(app.callsTo("/api/workspace/remove")[0].body).toMatchObject({ workspace: "rw2" });
  });

  it("Untrack all merged drops every fully merged task after confirmation", async () => {
    app = await mount({ "/api/mergebot": ALL_MERGED });
    const btn = (): HTMLButtonElement => button(app.root, "Untrack all merged (1)");
    expect(btn().disabled).toBe(false);
    await click(btn());
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack 1 fully-merged task?");
    await clickDialog("Discard");
    expect(groupNames()).toContain("17.0-fix-y");
    await click(btn());
    await clickDialog("Untrack");
    expect(groupNames()).toEqual(["18.0-task-x", "ext-branch"]);
    expect(button(app.root, "Untrack all merged (0)").disabled).toBe(true);
  });

  it("untracking one PR of a multi-repo task asks for that task's group", async () => {
    app = await mount();
    await click(groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".dash-kebab")!);
    // ambiguous which PR to open for a multi-PR task: no Open on GitHub/mergebot
    expect(menuItems()).toEqual(["Create workspace", "Review", "Untrack"]);
    await clickMenu("Untrack");
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack unmerged PRs?");
    await clickDialog("Untrack anyway");
    expect(groupNames()).toEqual(["17.0-fix-y", "ext-branch"]);
  });
});

describe("Reviews screen — row and forward-port menus", () => {
  it("opens the PR and its mergebot page in a new tab", async () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    app = await mount();
    await click(groupRows("ext-branch")[0].querySelector<HTMLButtonElement>(".dash-kebab")!);
    await clickMenu("Open on GitHub");
    expect(open).toHaveBeenLastCalledWith("https://github.com/other/lib/pull/4", "_blank");
    await click(groupRows("ext-branch")[0].querySelector<HTMLButtonElement>(".dash-kebab")!);
    await clickMenu("Open on mergebot");
    expect(String(open.mock.lastCall?.[0])).toContain("4");
    expect(String(open.mock.lastCall?.[0])).toContain("mergebot");
  });

  it("Create workspace explains when the PR's repo has no local checkout", async () => {
    app = await mount();
    await click(groupRows("ext-branch")[0].querySelector<HTMLButtonElement>(".dash-kebab")!);
    await clickMenu("Create workspace");
    expect(text(dialog()?.querySelector(".dialog-msg"))).toBe(
      "other/lib isn't a configured repo with a local checkout.",
    );
    await clickDialog("OK");
    expect(dialog()).toBeNull();
  });

  it("Create workspace for a task resolves every repo's PR head (and reports failures)", async () => {
    app = await mount({
      "/api/prs/head": () =>
        new Response(JSON.stringify({ ok: false, error: "no such PR" }), { status: 404 }),
    });
    await click(groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".dash-kebab")!);
    await clickMenu("Create workspace");
    expect(
      app
        .callsTo("/api/prs/head")
        .map((c) => c.body)
        .sort((a, b) => (a as { number: number }).number - (b as { number: number }).number),
    ).toEqual([
      { repo: "odoo/odoo", number: 1 },
      { repo: "odoo/enterprise", number: 2 },
    ]);
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Fetching PR branch failed");
    expect(text(dialog()?.querySelector(".dialog-msg"))).toContain("community: ");
  });

  it("a forward-port badge opens its menu; Send r+ posts the approval", async () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    app = await mount({ "/api/prs/r-plus": { ok: true } });
    const badge = () =>
      groupRows("17.0-fix-y")[0].querySelector<HTMLButtonElement>(".rev-fwports button")!;
    await click(badge());
    expect(menuItems()).toEqual([
      "Create workspace",
      "Open on GitHub",
      "Open on mergebot",
      "Send r+",
    ]);
    await clickMenu("Send r+");
    expect(app.callsTo("/api/prs/r-plus")[0].body).toEqual({ repo: "odoo/odoo", number: 30 });
    await click(badge());
    await clickMenu("Open on GitHub");
    expect(open).toHaveBeenLastCalledWith("https://github.com/odoo/odoo/pull/30", "_blank");
    await click(badge());
    await clickMenu("Open on mergebot");
    expect(String(open.mock.lastCall?.[0])).toContain("30");
  });
});

describe("Reviews screen — Claude reviews", () => {
  const REVIEW_TEXT = "## Looks fine\n\nMinor nits.\n\nScore: 82/100";

  it("the task menu's Review starts a review and lands on the workspace's Claude tab", async () => {
    app = await mount(
      { "/api/review-prompt": { content: "Go." }, "/api/workspace/claude": { ok: true } },
      WITH_WS,
    );
    await click(groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".dash-kebab")!);
    await clickMenu("Review");
    expect(app.callsTo("/api/workspace/claude/history")[0].body).toEqual({ workspace: "rw1" });
    expect(app.callsTo("/api/workspace/claude")[0].body).toMatchObject({
      workspace: "rw1",
      review: true,
    });
    expect(location.hash).toBe("#workspaces");
  });

  it("the review icon starts a review in place, and is a no-op while it runs", async () => {
    app = await mount(
      { "/api/review-prompt": { content: "Go." }, "/api/workspace/claude": { ok: true } },
      WITH_WS,
    );
    const icon = () => groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".rev-review")!;
    expect(icon().title).toBe("Run a Claude review for this task");
    await click(icon());
    expect(app.callsTo("/api/workspace/claude")).toHaveLength(1);
    expect(location.hash).toBe("#review-queue");
    expect(icon().classList.contains("running")).toBe(true);
    expect(icon().title).toBe("Claude is reviewing this task…");
    await click(icon());
    expect(app.callsTo("/api/workspace/claude")).toHaveLength(1);
  });

  it("a task without a configured-repo PR can't start a review", async () => {
    app = await mount();
    await click(groupHead("ext-branch").querySelector<HTMLButtonElement>(".rev-review")!);
    expect(app.callsTo("/api/prs/head")).toHaveLength(0);
    expect(app.callsTo("/api/workspace/claude")).toHaveLength(0);
  });

  it("a finished review shows its score and opens the review panel with its versions", async () => {
    app = await mount(
      {
        "/api/workspace/claude/history": {
          items: [{ role: "assistant", text: REVIEW_TEXT }],
          state: "idle",
        },
        "/api/workspace/claude/review": (body: unknown) => {
          const v = (body as { version?: number }).version ?? 2;
          return {
            text: v === 2 ? REVIEW_TEXT : "Old review.\n\nScore: 40/100",
            version: v,
            versions: [1, 2],
            created: 1_700_000_000,
          };
        },
        "/api/review-prompt": { ok: true, content: "Go again." },
        "/api/workspace/claude": { ok: true, state: "running" },
        "/api/code/remote-branch/sync-pr": { ok: true, error: null },
      },
      WITH_WS,
    );
    const icon = groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".rev-review")!;
    expect(icon.classList.contains("done")).toBe(true);
    expect(text(icon.querySelector(".rev-score"))).toBe("82");
    expect(icon.title).toBe(
      "Claude review available — merge-readiness guess: 82/100 — click to read it",
    );

    await click(icon);
    const panel = (): HTMLElement => document.querySelector<HTMLElement>(".review-panel")!;
    expect(text(panel().querySelector(".term-panel-title"))).toBe("Review · 18.0-task-x");
    expect(panel().querySelector(".review-panel-text h2")?.textContent).toBe("Looks fine");
    expect(text(panel().querySelector(".rev-score"))).toBe("82");
    expect(text(panel().querySelector(".review-panel-meta"))).toMatch(/^Reviewed /);
    expect(text(panel().querySelector(".review-panel-pager-label"))).toBe("2/2");
    expect(panel().querySelector<HTMLButtonElement>(".rp-pager-next")!.disabled).toBe(true);

    // browse to the older version and back
    await click(panel().querySelector<HTMLButtonElement>(".rp-pager-prev")!);
    expect(app.callsTo("/api/workspace/claude/review").at(-1)?.body).toEqual({
      workspace: "rw1",
      version: 1,
    });
    expect(text(panel().querySelector(".review-panel-pager-label"))).toBe("1/2");
    expect(text(panel().querySelector(".rev-score"))).toBe("40");
    expect(panel().querySelector<HTMLButtonElement>(".rp-pager-prev")!.disabled).toBe(true);
    await click(panel().querySelector<HTMLButtonElement>(".rp-pager-next")!);
    expect(text(panel().querySelector(".review-panel-pager-label"))).toBe("2/2");

    // Review again: a fresh review turn, the panel shows it's running
    await click(button(panel(), "Review again"));
    // the checkouts are first synced to their tracked PRs' current heads
    expect(
      app
        .callsTo("/api/code/remote-branch/sync-pr")
        .map((c) => c.body as { repo: string; github: string; number: number })
        .map(({ repo, github, number }) => ({ repo, github, number }))
        .sort((a, b) => a.number - b.number),
    ).toEqual([
      { repo: "community", github: "odoo/odoo", number: 1 },
      { repo: "enterprise", github: "odoo/enterprise", number: 2 },
    ]);
    expect(app.callsTo("/api/workspace/claude")[0].body).toMatchObject({
      workspace: "rw1",
      review: true,
    });
    expect(text(panel().querySelector(".review-panel-working"))).toContain(
      "Claude is reviewing again…",
    );
    expect(button(panel(), "Reviewing…").disabled).toBe(true);

    // Continue to chat: closes the panel and opens the workspace's Claude tab
    await click(button(panel(), "Continue to chat with claude"));
    expect(document.querySelector(".review-panel")).toBeNull();
    expect(location.hash).toBe("#workspaces");
  });

  it("the review panel says when nothing is saved, and closes on Escape", async () => {
    app = await mount(
      {
        "/api/workspace/claude/history": { items: [{ role: "assistant", text: "hi" }] },
        "/api/workspace/claude/review": {},
      },
      WITH_WS,
    );
    const icon = groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".rev-review")!;
    expect(icon.title).toBe("Claude review available — click to read it");
    await click(icon);
    expect(text(document.querySelector(".review-panel-body"))).toBe(
      "no review saved for this task yet",
    );
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await app.settle();
    expect(document.querySelector(".review-panel")).toBeNull();
  });
});

describe("requested of you", () => {
  const requested = {
    github: "odoo/odoo",
    number: 99,
    title: "[FIX] web: something",
    body: "**Task**: https://www.odoo.com/odoo/project/133/tasks/3969567",
    url: "https://github.com/odoo/odoo/pull/99",
    author: "bob",
    external: false,
    draft: false,
    labels: [],
    updated_at: "2026-10-15T10:00:00Z",
  };

  const mountRequested = () =>
    mount(
      {
        "/api/prs/review-requests": {
          ok: true,
          prs: [requested, { ...requested, number: 98, title: "other" }],
        },
      },
      { review_requests: true },
    );

  it("lists a requested PR and tracks it on click", async () => {
    app = await mountRequested();
    const row = app.root.querySelector<HTMLElement>(".rl-row")!;
    expect(text(row)).toContain("[FIX] web: something");
    expect(app.root.querySelectorAll(".rq-card .rl-row")).toHaveLength(2);
    await click(button(row, "Track"));
    await savedConfig((c) => expect(c.reviews.map((r) => r.id)).toContain("odoo/odoo#99"));
    expect(app.root.querySelectorAll(".rq-card .rl-row")).toHaveLength(2);
    expect(text(app.root.querySelector(".rq-card .rl-row .pr-state.open"))).toBe("tracked");
    expect(button(app.root.querySelector<HTMLElement>(".rq-card")!, "Track")).toBeDefined();
  });

  it("badges each requested PR with the status the tracked list shows", async () => {
    app = await mount(
      {
        "/api/prs/review-requests": {
          ok: true,
          prs: [requested, { ...requested, number: 98, title: "other" }],
        },
        "/api/prs/review-status": (body: unknown) => ({
          statuses: Object.fromEntries(
            (body as { prs: { github: string; number: number }[] }).prs.map((p) => [
              `${p.github}#${p.number}`,
              p.number === 98 ? "commented" : "to_review",
            ]),
          ),
        }),
      },
      { review_requests: true },
    );
    await app.settle();
    const badges = [
      ...app.root.querySelectorAll(".rq-card .rl-row .dash-pr-state:not(.rev-task)"),
    ].map(text);
    expect(badges).toEqual(["To review", "Commented"]);
  });

  it("marks a requested PR whose author is outside the organization", async () => {
    app = await mount(
      {
        "/api/prs/review-requests": {
          ok: true,
          prs: [requested, { ...requested, number: 98, author: "eve", external: true }],
        },
      },
      { review_requests: true },
    );
    const rows = [...app.root.querySelectorAll(".rq-card .rl-row")];
    expect(rows.map((r) => r.querySelector(".rev-external")?.getAttribute("title"))).toEqual([
      undefined,
      "eve is outside the organization",
    ]);
    await click(app.root.querySelector<HTMLInputElement>(".rev-chk input")!);
    expect(app.root.querySelectorAll(".rq-card .rl-row")).toHaveLength(1);
    expect(text(app.root.querySelector(".rq-card .rl-row"))).not.toContain("eve");
  });

  it("asks the status of each requested PR on its own, so a slow one doesn't hold the others", async () => {
    app = await mountRequested();
    const asked = app
      .callsTo("/api/prs/review-status")
      .map((c) => (c.body as { prs: { number: number }[] }).prs.map((p) => p.number));
    expect(asked.every((prs) => prs.length === 1)).toBe(true);
    expect(asked.flat()).toEqual(expect.arrayContaining([98, 99]));
  });

  it("shows the stage of a requested PR's task", async () => {
    app = await mount(
      {
        "/api/prs/review-requests": { ok: true, prs: [requested] },
        "/api/tasks": { ok: true, tasks: { "3969567": { name: "Docs links", stage: "Done" } } },
      },
      { review_requests: true, odoo_tasks: true },
    );
    await vi.waitFor(() =>
      expect(text(app.root.querySelector(".rq-card a.rev-task"))).toBe("Odoo: Done↗"),
    );
    expect(app.callsTo("/api/tasks")[0].body).toEqual({ ids: [3969567] });
  });

  it("Refresh re-asks the status of the requested PRs, bypassing the caches", async () => {
    app = await mountRequested();
    await click(button(app.root, "Refresh"));
    const forced = app
      .callsTo("/api/prs/review-status")
      .filter((c) => (c.body as { refresh: boolean }).refresh)
      .flatMap((c) => (c.body as { prs: { number: number }[] }).prs.map((p) => p.number));
    expect(forced).toContain(99);
    const mergebot = app
      .callsTo("/api/mergebot")
      .filter((c) => (c.body as { refresh: boolean }).refresh)
      .flatMap((c) => (c.body as { prs: { number: number }[] }).prs.map((p) => p.number));
    expect(mergebot).toContain(99);
  });

  it("links the odoo.com task a requested PR names, and only then", async () => {
    app = await mount(
      {
        "/api/prs/review-requests": {
          ok: true,
          prs: [requested, { ...requested, number: 98, title: "other", body: "" }],
        },
      },
      { review_requests: true },
    );
    const rows = [...app.root.querySelectorAll<HTMLElement>(".rq-card .rl-row")];
    expect(rows[0].querySelector<HTMLAnchorElement>("a.rev-task")?.href).toBe(
      "https://www.odoo.com/odoo/all-tasks/3969567",
    );
    expect(rows[1].querySelector("a.rev-task")).toBeNull(); // #98 names no task
  });

  it("shows a failed search instead of an empty list", async () => {
    app = await mount(
      { "/api/prs/review-requests": { ok: false, prs: [], error: "gh: not logged in" } },
      { review_requests: true },
    );
    expect(text(app.root.querySelector(".br-empty"))).toContain("gh: not logged in");
  });

  it("tags a watchlist row that GitHub still lists as requested", async () => {
    app = await mount(
      { "/api/prs/review-requests": { ok: true, prs: [{ ...requested, number: 1 }] } },
      { review_requests: true },
    );
    const tags = [...app.root.querySelectorAll(".rev-pr .pr-state")].map(text);
    expect(tags.filter((t) => t === "requested")).toHaveLength(1);
  });

  it("first searches with the default query", async () => {
    localStorage.removeItem("goo-review-requests-query");
    app = await mountRequested();
    expect(app.callsTo("/api/prs/review-requests")[0].body).toEqual({
      query: "review-requested:@me state:open archived:false label:framework-js-review",
    });
  });

  it("searches again with the edited query and remembers it", async () => {
    app = await mountRequested();
    const input = app.root.querySelector<HTMLInputElement>(".rq-query")!;
    input.value = "review-requested:@me label:x";
    input.dispatchEvent(new Event("change"));
    await app.settle();
    expect(app.callsTo("/api/prs/review-requests").at(-1)?.body).toEqual({
      query: "review-requested:@me label:x",
    });
    expect(localStorage.getItem("goo-review-requests-query")).toBe("review-requested:@me label:x");
  });

  it("Track all tracks every requested PR", async () => {
    app = await mountRequested();
    await click(button(app.root.querySelector<HTMLElement>(".rq-bar")!, "Track all"));
    await savedConfig((c) =>
      expect(c.reviews.map((r) => r.id)).toEqual(
        expect.arrayContaining(["odoo/odoo#99", "odoo/odoo#98"]),
      ),
    );
  });

  it("is off unless the setting is on", async () => {
    app = await mount();
    expect(app.root.querySelector(".rq-query")).toBeNull();
    expect(app.callsTo("/api/prs/review-requests")).toHaveLength(0);
  });
});
