import { afterEach, describe, expect, it, vi } from "vitest";
import { mountApp, type MountedApp, type Route } from "../helpers/app.ts";
import {
  MERGEBOT,
  PR_INFO,
  REVIEWS,
  REVIEW_ROUTES,
  mergebotRoute,
  prWire,
} from "../helpers/reviews_fixtures.ts";
import type { Config } from "../../src/core/config.ts";
import type { PrRef } from "../../src/core/code_plugin.ts";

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
// a row's Version / Repo / PR / Branch / Status cells, as text
const cols = (row: HTMLElement): string[] =>
  [...row.querySelectorAll("td:not(.pr-updated)")].slice(0, 5).map(text);
const kebab = (row: HTMLElement): HTMLButtonElement =>
  row.querySelector<HTMLButtonElement>(".dash-kebab")!;
// a task's "Show N previous pull requests" button
const previousToggle = (branch: string): HTMLButtonElement =>
  groupRows(branch)[0].querySelector<HTMLButtonElement>(".rev-previous")!;
// an open menu's link entry's target
const menuHref = (label: string): string | null =>
  [...document.querySelectorAll<HTMLAnchorElement>(".action-menu a.dash-menu-item")]
    .find((a) => text(a) === label)
    ?.getAttribute("href") ?? null;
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
  it("shows each open PR's CI as a pill right of its status, its checks a click away", async () => {
    const check = (context: string, state: string) => ({
      context,
      state,
      url: `https://ci.example/${context}`,
    });
    const ci = (...checks: ReturnType<typeof check>[]) => ({ overall: "", runbot: "", checks });
    const withCi: Record<string, ReturnType<typeof ci>> = {
      "odoo/odoo#1": ci(check("ci/runbot", "pending"), check("ci/style", "success")),
      "odoo/odoo#3": ci(check("ci/runbot", "success")),
      "odoo/odoo#30": ci(check("ci/runbot", "success"), check("ci/style", "failure")),
      "other/lib#4": ci(check("ci/runbot", "success")),
    };
    app = await mount({
      "/api/prs/info": (body: unknown) => {
        const asked = (body as { prs: PrRef[] }).prs.map((p) => `${p.github}#${p.number}`);
        return {
          prs: PR_INFO.prs
            .map((pr) => ({ ...pr, ci: withCi[`${pr.github}#${pr.number}`] ?? null }))
            .filter((pr) => asked.includes(`${pr.github}#${pr.number}`)),
        };
      },
    });
    expect(app.root.querySelectorAll("thead th").length).toBe(7); // no CI column
    const pill = (row: HTMLElement) => row.querySelector<HTMLElement>(".rev-status .rev-ci");
    const pills = (row: HTMLElement) =>
      [...row.querySelectorAll(".rev-status > *")].map((el) => [el.className, text(el)]);
    const [c, e] = groupRows("18.0-task-x");
    expect(pills(c)).toEqual([
      ["dash-pr-state blocked", "To review"],
      ["dash-ci rev-ci run", "CI"],
    ]);
    expect(pill(e)).toBe(null); // no checks known
    const [fold, fw] = groupRows("17.0-fix-y"); // the merged odoo/odoo#3 is folded
    expect(pill(fw)!.className).toBe("dash-ci rev-ci fail");
    expect(pill(groupRows("ext-branch")[0])!.className).toBe("dash-ci rev-ci pass");
    await click(previousToggle("17.0-fix-y"));
    expect(pill(groupRows("17.0-fix-y")[0])).toBe(null); // merged: no CI pill
    expect(fold.isConnected).toBe(false);
    expect(groupHead("17.0-fix-y").querySelector(".rev-ci")).toBe(null);

    await click(pill(groupRows("17.0-fix-y")[1])!);
    const items = [...document.querySelectorAll<HTMLAnchorElement>(".ci-menu .ci-menu-item")];
    expect(
      items.map((a) => [text(a.querySelector(".ci-menu-ctx")), a.getAttribute("href")]),
    ).toEqual([
      ["ci/runbot", "https://ci.example/ci/runbot"],
      ["ci/style", "https://ci.example/ci/style"],
    ]);
    expect(document.querySelector(".ci-menu")!.classList.contains("hidden")).toBe(false);
    await click(app.root.querySelector<HTMLElement>("h1")!); // a click elsewhere closes it
    expect(document.querySelector(".ci-menu")!.classList.contains("hidden")).toBe(true);
  });

  it("groups tracked PRs by branch, one row per PR and forward port", async () => {
    app = await mount();
    expect(text(app.root.querySelector("h1"))).toBe("Reviews");
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("4 PRs");
    expect(groupNames()).toEqual(["18.0-task-x", "17.0-fix-y", "ext-branch"]);

    // a multi-repo task: one row per repo, statuses on the rows only
    const head = groupHead("18.0-task-x");
    expect(head.querySelector(".dash-pr-state")).toBe(null);
    expect(text(head.querySelector(".rl-group-count"))).toBe("(2)");
    const [c, e] = groupRows("18.0-task-x");
    expect(cols(c)).toEqual(["18.0", "odoo/odoo#1", "Title 1", "18.0-task-x", "To review"]);
    expect(c.querySelector<HTMLAnchorElement>(".pr-link")?.href).toBe(
      "https://github.com/odoo/odoo/pull/1",
    );
    expect(cols(e)).toEqual([
      "18.0",
      "odoo/enterprise#2",
      "Title 2draft",
      "18.0-task-x",
      "Reviewed",
    ]);
    expect(c.querySelector<HTMLAnchorElement>(".rev-branch-name")?.href).toBe(
      "https://github.com/odoo-dev/odoo/tree/18.0-task-x",
    );

    // merged by mergebot (GitHub says closed), then the forward port fw-bot opened
    // (none for the version it hasn't opened one in yet). The merged PR before the
    // latest opened one is folded.
    let rows = groupRows("17.0-fix-y");
    expect(rows[0].classList.contains("rev-fold")).toBe(true);
    expect(text(previousToggle("17.0-fix-y"))).toBe("Show 1 previous pull request");
    // the count is the task's every PR, folded ones included
    expect(text(groupHead("17.0-fix-y").querySelector(".rl-group-count"))).toBe("(2)");
    expect(rows.slice(1).map(cols)).toEqual([
      ["18.0", "odoo/odoo#30", "Title 30", "18.0-17.0-fix-y-fw", "To review"],
    ]);
    expect(kebab(rows[0])).toBeNull();
    await click(previousToggle("17.0-fix-y"));
    rows = groupRows("17.0-fix-y");
    // the button is gone once the previous pull requests are shown
    expect(rows.map((r) => cols(r)[2])).toEqual(["Title 3", "Title 30"]);
    expect(cols(rows[0])).toEqual(["17.0", "odoo/odoo#3", "Title 3", "17.0-fix-y", "Merged"]);
    expect(text(groupHead("17.0-fix-y").querySelector(".rl-group-count"))).toBe("(2)");
    // the header acts on the tracked PR alone
    expect(groupHead("17.0-fix-y").querySelector(".rev-important.on")).not.toBeNull();

    // a repo that isn't configured shows its github slug; mergebot "ready" = r+'d
    const [ext] = groupRows("ext-branch");
    expect(cols(ext)).toEqual(["main", "other/lib#4", "Title 4", "ext-branch", "R+'d"]);

    // the forward port's own status was fetched as well
    const asked = app
      .callsTo("/api/mergebot")
      .flatMap((c) => (c.body as { prs: { number: number }[] }).prs.map((p) => p.number));
    expect(asked).toContain(30);
    expect(text(app.root.querySelector(".panel-top-right .meta"))).toBe("updated just now");
  });

  it("lists a version's community PR before its enterprise one, whatever the config order", async () => {
    app = await mount({}, {
      reviews: [REVIEWS[1], REVIEWS[0]],
      repos: [
        { id: "enterprise", github: "odoo/enterprise" },
        { id: "community", github: "odoo/odoo" },
      ],
    } as unknown as Partial<Config>);
    expect(groupRows("18.0-task-x").map((r) => cols(r)[1])).toEqual([
      "odoo/odoo#1",
      "odoo/enterprise#2",
    ]);
  });

  it("lists a task's PRs by version, a tracked forward port included", async () => {
    const fw = prWire("odoo/enterprise", 31, "saas-18.1-17.0-fix-y-1234-fw", {
      base: "saas-18.1",
    });
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: [...PR_INFO.prs, fw].filter((p) =>
            (body as { prs: PrRef[] }).prs.some(
              (r) => r.github === p.github && r.number === p.number,
            ),
          ),
        }),
      },
      {
        reviews: [...REVIEWS, { id: "odoo/enterprise#31", github: "odoo/enterprise", number: 31 }],
      },
    );
    await click(previousToggle("17.0-fix-y"));
    expect(groupRows("17.0-fix-y").map((r) => cols(r).slice(0, 2))).toEqual([
      ["17.0", "odoo/odoo#3"],
      ["18.0", "odoo/odoo#30"],
      ["saas-18.1", "odoo/enterprise#31"],
    ]);
  });

  it("lists a tracked mergebot forward-port under the task of its source branch", async () => {
    const fw = prWire("odoo/odoo", 40, "saas-18.2-18.0-task-x-598464-fw", { base: "saas-18.2" });
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: [...PR_INFO.prs, fw].filter((p) =>
            (body as { prs: PrRef[] }).prs.some(
              (r) => r.github === p.github && r.number === p.number,
            ),
          ),
        }),
      },
      { reviews: [...REVIEWS, { id: "odoo/odoo#40", github: "odoo/odoo", number: 40 }] },
    );
    expect(groupNames()).toEqual(["18.0-task-x", "17.0-fix-y", "ext-branch"]);
    expect(groupRows("18.0-task-x").map((r) => cols(r)[1])).toEqual([
      "odoo/odoo#1",
      "odoo/enterprise#2",
      "odoo/odoo#40",
    ]);
    // its own branch name is still the one shown on its row
    expect(cols(groupRows("18.0-task-x")[2])[3]).toBe("saas-18.2-18.0-task-x-598464-fw");
  });

  it("folds by version across linked chains starting at different versions", async () => {
    const pull = (github: string, number: number, status: string) => ({
      github,
      number,
      status,
      detail: "",
      category: "",
    });
    const row = (branch: string, ...pulls: ReturnType<typeof pull>[]) => ({
      branch,
      cells: [{ repository: "odoo/odoo", pulls }],
    });
    // the community chain starts at 17.0, the enterprise one at 18.0: the latest
    // version's rows stay listed, merged or not
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => ({
          prs: [
            ...PR_INFO.prs,
            prWire("odoo/enterprise", 5, "17.0-fix-y", { base: "18.0", state: "closed" }),
          ].filter((p) =>
            (body as { prs: PrRef[] }).prs.some(
              (r) => r.github === p.github && r.number === p.number,
            ),
          ),
        }),
        "/api/mergebot": mergebotRoute({
          ...MERGEBOT,
          states: { ...MERGEBOT.states, "odoo/enterprise#5": "merged" },
          forward_ports: {
            "odoo/odoo#3": [
              row("18.0", pull("odoo/odoo", 30, "merged at x")),
              row("saas-18.1", pull("odoo/odoo", 31, "opened")),
            ],
            "odoo/enterprise#5": [row("saas-18.1", pull("odoo/enterprise", 51, "merged at y"))],
          },
        }),
      },
      {
        reviews: [...REVIEWS, { id: "odoo/enterprise#5", github: "odoo/enterprise", number: 5 }],
      },
    );
    expect(groupRows("17.0-fix-y").map((r) => cols(r)[1] || cols(r)[2])).toEqual([
      "Show 3 previous pull requests",
      "odoo/odoo#31",
      "odoo/enterprise#51",
    ]);
  });

  it("leaves out a forward port closed unmerged, and marks a tracked PR closed as such", async () => {
    const [fw] = MERGEBOT.forward_ports["odoo/odoo#3"];
    const pull = (number: number, status: string) => ({
      ...fw.cells[0].pulls[0],
      number,
      status,
    });
    app = await mount({
      "/api/mergebot": mergebotRoute({
        ...MERGEBOT,
        states: { ...MERGEBOT.states, "odoo/odoo#1": "closed" },
        forward_ports: {
          "odoo/odoo#3": [
            { ...fw, cells: [{ ...fw.cells[0], pulls: [pull(30, "closed"), pull(31, "opened")] }] },
          ],
        },
      }),
    });
    expect(groupRows("17.0-fix-y").map((r) => cols(r)[1])).toEqual(["", "odoo/odoo#31"]);
    expect(text(groupHead("17.0-fix-y").querySelector(".rl-group-count"))).toBe("(2)");
    const asked = app
      .callsTo("/api/prs/info")
      .flatMap((c) => (c.body as { prs: PrRef[] }).prs.map((p) => p.number));
    expect(asked).not.toContain(30);
    expect(text(groupRows("18.0-task-x")[0].querySelector(".dash-pr-state"))).toBe("Closed");
  });

  it("fetches a folded previous pull request's info only once shown", async () => {
    const [fw, pending] = MERGEBOT.forward_ports["odoo/odoo#3"];
    const mergedFw = {
      ...fw,
      cells: [{ ...fw.cells[0], pulls: [{ ...fw.cells[0].pulls[0], status: "merged at today" }] }],
    };
    const open = {
      ...pending,
      cells: [
        {
          ...pending.cells[0],
          pulls: [{ github: "odoo/odoo", number: 31, status: "", detail: "", category: "pending" }],
        },
      ],
    };
    app = await mount({
      "/api/mergebot": mergebotRoute({
        ...MERGEBOT,
        forward_ports: { "odoo/odoo#3": [mergedFw, open] },
      }),
    });
    const asked = () =>
      app
        .callsTo("/api/prs/info")
        .flatMap((c) => (c.body as { prs: PrRef[] }).prs.map((p) => p.number));
    // 17.0 (tracked) and 18.0 are merged before saas-18.1, the latest opened
    expect(groupRows("17.0-fix-y").map((r) => cols(r)[2])).toEqual([
      "Show 2 previous pull requests",
      "…",
    ]);
    expect(asked()).toContain(31);
    expect(asked()).not.toContain(30);
    await click(previousToggle("17.0-fix-y"));
    expect(asked()).toContain(30);
    expect(groupRows("17.0-fix-y").map((r) => cols(r)[0])).toEqual(["17.0", "18.0", "saas-18.1"]);
  });

  it("asks no mergebot page nor review status of a PR already known merged", async () => {
    const [fw, pending] = MERGEBOT.forward_ports["odoo/odoo#3"];
    const mergedFw = {
      ...fw,
      cells: [{ ...fw.cells[0], pulls: [{ ...fw.cells[0].pulls[0], status: "merged at today" }] }],
    };
    app = await mount({
      "/api/mergebot": mergebotRoute({
        ...MERGEBOT,
        forward_ports: { "odoo/odoo#3": [mergedFw, pending] },
      }),
    });
    expect(cols(groupRows("17.0-fix-y")[1])[4]).toBe("Merged");
    const asked = (route: string) =>
      app
        .callsTo(route)
        .flatMap((c) => (c.body as { prs: PrRef[] }).prs.map((p) => `${p.github}#${p.number}`));
    // the forward port: merged per the matrix; the tracked PR: closed on GitHub
    expect(asked("/api/mergebot")).not.toContain("odoo/odoo#30");
    expect(asked("/api/prs/review-status")).not.toContain("odoo/odoo#30");
    expect(asked("/api/prs/review-status")).not.toContain("odoo/odoo#3");
    expect(asked("/api/prs/review-status")).toContain("odoo/odoo#1");
    expect(asked("/api/prs/info")).toContain("odoo/odoo#30"); // its title and branch
  });

  it("a reload paints the cached data at once, revalidating it with Refresh spinning", async () => {
    app = await mount();
    app.destroy();
    const infoRoute = REVIEW_ROUTES["/api/prs/info"] as (body: unknown) => typeof PR_INFO;
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    app = await mount({
      "/api/prs/info": async (body: unknown) => {
        await held;
        const reply = infoRoute(body);
        return { prs: reply.prs.map((p) => ({ ...p, title: `Fresh ${p.number}` })) };
      },
    });
    const refresh = button(app.root, "Refresh");
    expect(text(groupRows("18.0-task-x")[0].querySelector(".rev-pr-title"))).toBe("Title 1");
    expect(refresh.disabled).toBe(true);
    expect(refresh.querySelector(".rev-refresh-spin")).not.toBeNull();
    // the closed (mergebot-merged) PR's info is final: not asked again — but not its
    // mergebot state yet, fw-bot's forward ports of it aren't all merged
    const asked = (route: string) =>
      app
        .callsTo(route)
        .flatMap((c) => (c.body as { prs: PrRef[] }).prs.map((p) => `${p.github}#${p.number}`));
    expect(asked("/api/prs/info").sort()).toEqual([
      "odoo/enterprise#2",
      "odoo/odoo#1",
      "odoo/odoo#30",
      "other/lib#4",
    ]);
    expect(asked("/api/mergebot")).toContain("odoo/odoo#3");
    release();
    await app.settle();
    expect(text(groupRows("18.0-task-x")[0].querySelector(".rev-pr-title"))).toBe("Fresh 1");
    expect(refresh.disabled).toBe(false);
    expect(refresh.querySelector(".rev-refresh-spin")).toBeNull();
  });

  it("shows placeholders while a tracked PR's info hasn't loaded", async () => {
    app = await mount({ "/api/prs/info": { prs: [] } });
    // unloaded rows group alone, by their own id
    expect(groupNames()).toContain("odoo/odoo#1");
    const [row] = groupRows("odoo/odoo#1");
    expect(cols(row)).toEqual(["—", "odoo/odoo#1", "…", "—", "—"]);
    // a PR GitHub doesn't return is re-asked only when other state lands, not in a loop
    const asked = app.callsTo("/api/prs/info").length;
    expect(asked).toBeLessThan(8);
    await app.settle();
    expect(app.callsTo("/api/prs/info")).toHaveLength(asked);
  });

  it("shows each PR's last update, sorting tasks by their latest one on demand", async () => {
    const daysAgo: Record<number, number> = { 1: 5, 2: 2, 3: 20, 30: 1, 4: 3 };
    app = await mount({
      "/api/prs/info": (body: unknown) => ({
        prs: PR_INFO.prs
          .filter((p) =>
            (body as { prs: PrRef[] }).prs.some(
              (r) => r.github === p.github && r.number === p.number,
            ),
          )
          .map((p) => ({
            ...p,
            updated_at: new Date(Date.now() - daysAgo[p.number] * 24 * 3600 * 1000).toISOString(),
          })),
      }),
    });
    expect(
      [...groupRows("18.0-task-x")].map((r) => text(r.querySelector("td.pr-updated")!)),
    ).toEqual(["5d ago", "2d ago"]);
    const sort = () =>
      click(
        [...app.root.querySelectorAll<HTMLElement>(".pr-list th")].find((th) =>
          text(th).startsWith("Last update"),
        )!,
      );
    const tracked = ["18.0-task-x", "17.0-fix-y", "ext-branch"];
    expect(groupNames()).toEqual(tracked);
    await sort(); // latest first: 17.0-fix-y by its forward port
    expect(groupNames()).toEqual(["17.0-fix-y", "18.0-task-x", "ext-branch"]);
    await sort();
    expect(groupNames()).toEqual(["ext-branch", "18.0-task-x", "17.0-fix-y"]);
    await sort(); // back to the order they were tracked in
    expect(groupNames()).toEqual(tracked);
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

  it("shows a PR in a mergebot staging as Staged, and filters on it", async () => {
    app = await mount({
      "/api/mergebot": mergebotRoute({
        ...MERGEBOT,
        states: { ...MERGEBOT.states, "other/lib#4": "staged" },
      }),
    });
    expect(cols(groupRows("ext-branch")[0])[4]).toBe("Staged");
    const sel = app.root.querySelector<HTMLSelectElement>(".panel-filters select")!;
    sel.value = "staged";
    sel.dispatchEvent(new Event("change"));
    await app.settle();
    expect(groupNames()).toEqual(["ext-branch"]);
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

  it("Refresh tracks a task's PR opened in another repo since the task was tracked", async () => {
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => {
          const keys = new Set(
            (body as { prs: PrRef[] }).prs.map((p) => `${p.github}#${p.number}`),
          );
          const prs = [...PR_INFO.prs, prWire("odoo/enterprise", 7, "18.0-solo")];
          return { prs: prs.filter((p) => keys.has(`${p.github}#${p.number}`)) };
        },
        "/api/prs/for-branches": { prs: [prWire("odoo/odoo", 8, "18.0-solo")] },
      },
      { reviews: [...REVIEWS, { id: "odoo/enterprise#7", github: "odoo/enterprise", number: 7 }] },
    );
    await click(button(app.root, "Refresh"));
    // only the open PRs' branches, in the configured repos no tracked PR covers:
    // 18.0-task-x has both, 17.0-fix-y is closed
    expect(app.callsTo("/api/prs/for-branches").map((c) => c.body)).toEqual([
      {
        branches: [
          { github: "odoo/odoo", branch: "ext-branch" },
          { github: "odoo/enterprise", branch: "ext-branch" },
          { github: "odoo/odoo", branch: "18.0-solo" },
        ],
        refresh: true,
      },
    ]);
    expect(groupRows("18.0-solo").map((r) => text(r.querySelector(".pr-link")))).toEqual([
      "odoo/odoo#8",
      "odoo/enterprise#7",
    ]);
    await savedConfig((c) => expect(c.reviews.map((r) => r.id)).toContain("odoo/odoo#8"));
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
    // ordered by repo, as configured
    expect(groupRows("19.0-new").map((r) => text(r.querySelector(".pr-link")))).toEqual([
      "odoo/odoo#5",
      "odoo/enterprise#6",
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

  it("caches stages: a reload shows them with no call to odoo.com", async () => {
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
    const untrack = async () => {
      await click(groupHead("ext-branch").querySelector<HTMLButtonElement>(".dash-kebab")!);
      await clickMenu("Untrack");
    };
    await untrack();
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack unmerged PR?");
    await clickDialog("Discard");
    expect(groupNames()).toContain("ext-branch");

    await untrack();
    await clickDialog("Untrack anyway");
    expect(groupNames()).not.toContain("ext-branch");
    expect(text(app.root.querySelector(".panel-inline-actions .sub"))).toBe("3 PRs");
  });

  it("untracks a fully merged task without asking, removing all its local state", async () => {
    app = await mount(
      {
        "/api/mergebot": ALL_MERGED,
        "/api/workspace/remove": { ok: true },
        "/api/databases/drop": { ok: true },
        "/api/code/branches/delete-pr": { deleted: true, kept: null },
      },
      {
        workspaces: [
          { ...REVIEW_WS, id: "rw2", name: "17.0-fix-y", location: "worktree", db: "17.0-fix-y" },
        ],
      } as unknown as Partial<Config>,
    );
    await click(groupHead("17.0-fix-y").querySelector<HTMLButtonElement>(".dash-kebab")!);
    expect(menuItems()).toEqual([
      "Open on Mergebot",
      "Open on Runbot",
      "Create workspace",
      "Review",
      "Untrack",
    ]);
    await clickMenu("Untrack");
    expect(dialog()).toBeNull();
    expect(groupNames()).not.toContain("17.0-fix-y");
    expect(app.callsTo("/api/workspace/remove")[0].body).toMatchObject({ workspace: "rw2" });
    expect(app.callsTo("/api/databases/drop")[0].body).toMatchObject({ name: "17.0-fix-y" });
    // the tracked PR's branch only, not its forward port's
    expect(app.callsTo("/api/code/branches/delete-pr").map((c) => c.body)).toEqual([
      expect.objectContaining({ github: "odoo/odoo", number: 3, branch: "17.0-fix-y" }),
    ]);
  });

  it("Untrack all closed drops every merged or closed task after confirmation", async () => {
    app = await mount({
      "/api/mergebot": mergebotRoute({
        ...MERGEBOT,
        // 17.0-fix-y is fully merged, ext-branch closed unmerged, 18.0-task-x half closed
        states: {
          ...MERGEBOT.states,
          "odoo/odoo#30": "merged",
          "other/lib#4": "closed",
          "odoo/odoo#1": "closed",
        },
        forward_ports: { "odoo/odoo#3": [MERGEBOT.forward_ports["odoo/odoo#3"][0]] },
      }),
    });
    const btn = (): HTMLButtonElement => button(app.root, "Untrack all closed (2)");
    await click(btn());
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack 2 closed tasks?");
    await clickDialog("Discard");
    expect(groupNames()).toContain("17.0-fix-y");
    await click(btn());
    await clickDialog("Untrack");
    expect(groupNames()).toEqual(["18.0-task-x"]);
    expect(text(app.root).includes("Untrack all closed")).toBe(false);
  });

  it("untracking one PR of a multi-repo task asks for that task's group", async () => {
    app = await mount();
    await click(groupHead("18.0-task-x").querySelector<HTMLButtonElement>(".dash-kebab")!);
    // ambiguous which PR to open for a multi-PR task: no links
    expect(menuItems()).toEqual(["Create workspace", "Review", "Untrack"]);
    await clickMenu("Untrack");
    expect(text(dialog()?.querySelector(".dialog-title"))).toBe("Untrack unmerged PRs?");
    await clickDialog("Untrack anyway");
    expect(groupNames()).toEqual(["17.0-fix-y", "ext-branch"]);
    // the branch goes in each repo of the task
    expect(app.callsTo("/api/code/branches/delete-pr").map((c) => c.body)).toEqual([
      expect.objectContaining({ github: "odoo/odoo", number: 1, branch: "18.0-task-x" }),
      expect.objectContaining({ github: "odoo/enterprise", number: 2, branch: "18.0-task-x" }),
    ]);
  });
});

describe("Reviews screen — row menus", () => {
  it("links a tracked PR to mergebot and runbot; untracking is the task's", async () => {
    app = await mount();
    await click(kebab(groupRows("ext-branch")[0]));
    expect(menuItems()).toEqual(["Open on Mergebot", "Open on Runbot", "Create workspace"]);
    expect(menuHref("Open on Mergebot")).toContain("/other/lib/pull/4");
    expect(menuHref("Open on Runbot")).toBe("https://runbot.odoo.com/runbot/bundle/ext-branch");
  });

  it("Create workspace explains when the PR's repo has no local checkout", async () => {
    app = await mount();
    await click(kebab(groupRows("ext-branch")[0]));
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

  it("a forward port's menu links it and sends r+", async () => {
    app = await mount({ "/api/prs/r-plus": { ok: true } });
    await click(kebab(groupRows("17.0-fix-y")[1]));
    expect(menuItems()).toEqual([
      "Open on Mergebot",
      "Open on Runbot",
      "Create workspace",
      "Send r+",
    ]);
    expect(menuHref("Open on Runbot")).toBe(
      "https://runbot.odoo.com/runbot/bundle/18.0-17.0-fix-y-fw",
    );
    await clickMenu("Send r+");
    expect(app.callsTo("/api/prs/r-plus")[0].body).toEqual({ repo: "odoo/odoo", number: 30 });
  });

  it("offers Rebase on a conflicting PR, run by Haiku in the task's review workspace", async () => {
    app = await mount(
      {
        "/api/prs/info": (body: unknown) => {
          const asked = (body as { prs: PrRef[] }).prs.map((p) => `${p.github}#${p.number}`);
          return {
            prs: PR_INFO.prs
              .map((pr) => ({ ...pr, conflicting: pr.github === "odoo/odoo" && pr.number === 1 }))
              .filter((pr) => asked.includes(`${pr.github}#${pr.number}`)),
          };
        },
        "/api/workspace/claude": { ok: true },
      },
      WITH_WS,
    );
    const [community, enterprise] = groupRows("18.0-task-x");
    await click(kebab(enterprise));
    expect(menuItems()).not.toContain("Rebase");
    await click(app.root.querySelector<HTMLElement>("h1")!);
    await click(kebab(community));
    expect(menuItems()).toContain("Rebase");
    await clickMenu("Rebase");
    const [send] = app.callsTo("/api/workspace/claude");
    expect(send.body).toMatchObject({ workspace: "rw1", model: "haiku", review: false });
    expect((send.body as { prompt: string }).prompt).toContain(
      'Rebase the pull request odoo/odoo#1 (branch "18.0-task-x")',
    );
    expect(location.hash).toBe("#workspaces");
  });

  it("lists each repo's forward ports of a multi-repo task, by version then repo", async () => {
    const pull = (github: string, number: number) => ({
      github,
      number,
      status: "",
      detail: "",
      category: "pending",
    });
    const matrix = [
      {
        branch: "18.0",
        cells: [
          { repository: "odoo/odoo", pulls: [pull("odoo/odoo", 30)] },
          { repository: "odoo/enterprise", pulls: [pull("odoo/enterprise", 31)] },
        ],
      },
      {
        branch: "saas-18.1",
        cells: [
          { repository: "odoo/odoo", pulls: [] },
          { repository: "odoo/enterprise", pulls: [pull("odoo/enterprise", 32)] },
        ],
      },
    ];
    const mb = {
      ...MERGEBOT,
      states: { ...MERGEBOT.states, "odoo/enterprise#33": "merged" },
      forward_ports: {
        "odoo/odoo#3": matrix,
        "odoo/enterprise#33": matrix,
      },
    };
    app = await mount(
      {
        "/api/mergebot": mergebotRoute(mb),
        "/api/prs/info": (body: unknown) => ({
          prs: [
            ...PR_INFO.prs,
            prWire("odoo/enterprise", 33, "17.0-fix-y", { base: "17.0", state: "closed" }),
            prWire("odoo/enterprise", 31, "18.0-17.0-fix-y-fw-ent"),
          ].filter((p) =>
            (body as { prs: PrRef[] }).prs.some(
              (q) => q.github === p.github && q.number === p.number,
            ),
          ),
        }),
        "/api/prs/head": () =>
          new Response(JSON.stringify({ ok: false, error: "no such PR" }), { status: 404 }),
      },
      {
        reviews: [
          ...REVIEWS,
          { id: "odoo/enterprise#33", github: "odoo/enterprise", number: 33 },
          // the forward port, tracked as a task of its own too
          { id: "odoo/odoo#30", github: "odoo/odoo", number: 30 },
        ],
      },
    );
    await click(previousToggle("17.0-fix-y"));
    const rows = groupRows("17.0-fix-y");
    expect(rows.map((r) => cols(r).slice(0, 3))).toEqual([
      ["17.0", "odoo/odoo#3", "Title 3"],
      ["17.0", "odoo/enterprise#33", "Title 33"],
      ["18.0", "odoo/odoo#30", "Title 30"],
      ["18.0", "odoo/enterprise#31", "Title 31"],
      ["saas-18.1", "odoo/enterprise#32", "…"],
    ]);
    // each version's rows are drawn as one block
    expect(rows.map((r) => r.className.replace("rl-row", "").trim())).toEqual([
      "rev-run rev-run-start",
      "rev-run rev-run-end",
      "rev-run rev-run-start",
      "rev-run rev-run-end",
      "",
    ]);
    // a lone version is no run, even where another task lists the same row in one
    expect(groupRows("ext-branch")[0].className).not.toContain("rev-run");
    expect(groupRows("18.0-17.0-fix-y-fw")[0].className).not.toContain("rev-run");
    // a forward port's workspace spans every repo's PR of its version
    await click(kebab(rows[3]));
    await clickMenu("Create workspace");
    expect(
      app
        .callsTo("/api/prs/head")
        .map((c) => c.body)
        .sort((a, b) => (a as { number: number }).number - (b as { number: number }).number),
    ).toEqual([
      { repo: "odoo/odoo", number: 30 },
      { repo: "odoo/enterprise", number: 31 },
    ]);
  });

  it("copies a row's branch name", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    app = await mount();
    await click(groupRows("17.0-fix-y")[1].querySelector<HTMLButtonElement>(".rev-copy")!);
    expect(writeText).toHaveBeenCalledWith("18.0-17.0-fix-y-fw");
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
