// The PR list shared by the Branches & PRs and Reviews screens: rows grouped by
// task (the branch name several repos' PRs share, a forward port's being its source
// branch's, see branchGroup), in the same columns. A merged PR is followed by a row
// per forward port fw-bot opened for it, its previous versions folded.
//
// Each screen builds a `PrTasks` (the view model) from the rows it tracks, and
// renders it with `PrList` (the table), `StatusFilter` and `RefreshControl`. Only
// the rows, the row menu's own actions and the group header's controls differ.

import { Component, computed, signal, t, useEffect, usePlugin, useProps, xml } from "@odoo/owl";
import { CodePlugin } from "./code_plugin.ts";
import { appBus, DirtyBadge, ICONS, m, mbIsRPlus } from "./common.ts";
import { branchGroup } from "./config.ts";
import { repoUrls } from "./config_models.ts";
import { ConfigPlugin } from "./config_plugin.ts";
import { prKey } from "./models.ts";
import { RecordList, recordset } from "./recordset.ts";
import { ReviewsPlugin } from "./reviews_plugin.ts";
import { TaskButton } from "./task_button.ts";
import { TasksPlugin } from "./tasks_plugin.ts";
import { timeAgo } from "./utils.ts";
import type { Signal, Type } from "@odoo/owl";
import type { PrRef } from "./code_plugin.ts";
import type { ActionMenuDetail, CiMenuDetail, MenuAction } from "./menus.ts";
import type { CiCheck, PullRequest, PullRequestWire } from "./models.ts";
import type { ForwardPortPull, ForwardPortRow } from "./observed_models.ts";
import type { ReviewStatus } from "./reviews_plugin.ts";

// a repo's local branch (CodePlugin's branch scan), carried by its PR's row, or by a
// row of its own when it has none
export interface LocalBranch {
  repo: string;
  branch: string;
  path: string;
  github: string;
  push_remote: string;
  remote: boolean; // pushed
  base: boolean; // a base branch (master, saas-*, …)
  active: boolean; // checked out in its repo
  dirty: boolean; // checked out AND the working tree is dirty
  repoDirty: boolean; // the repo's working tree (its current branch)
  pr: PullRequest | undefined; // the principal PR — open if any, else most recently updated
}

// one row: a PR the screen tracks, one of its forward ports, or a branch without PR
export interface PrRow {
  id: string; // "github#number"
  github: string;
  number: number; // 0: no PR
  branch: string; // the task's: the head branch's group, or `id` until it's known
  version: string; // the PR's target branch ("" until known)
  head: string; // the PR's own head branch ("" until known)
  headUrl: string; // that branch on GitHub ("" until known, or not pushed)
  title: string;
  body: string;
  url: string;
  state: string; // GitHub's: open | closed | merged ("" until loaded)
  draft: boolean;
  conflicting: boolean; // GitHub says the PR conflicts with its base
  external: boolean; // authored by someone outside the repo's org
  updated: string; // last update, ISO ("" until known)
  ci: CiCheck[];
  loaded: boolean;
  reviewStatus: ReviewStatus | undefined;
  forwardPort: boolean; // a forward port of a tracked PR, not tracked itself
  previous: number; // >0: the row folding that many previous pull requests (no PR)
  important: boolean;
  local?: LocalBranch;
}

// a task: the rows sharing one branch name
export interface PrTask {
  key: string; // the branch
  tracked: PrRow[]; // the screen's own rows
  rows: PrRow[]; // the same + the forward ports, by version then repo
  folded: PrRow[]; // `rows`, the previous pull requests behind a toggle row
  updated: number; // the latest update (ms) across its rows
}

export type StatusKey =
  "merged" | "closed" | "error" | "staged" | "rplus" | "reviewed" | "commented" | "to_review";

type SortDir = "" | "asc" | "desc"; // "": the order of the tracked rows

interface PrTasksOptions {
  tracked: () => PrRow[];
  menu: (row: PrRow) => MenuAction[]; // the screen's own row actions
  filter?: (task: PrTask) => boolean;
  sort?: SortDir; // the initial order
  status?: string; // the initial status filter
  reviewStatus?: boolean; // whether the rows tell if the user reviewed them
}

interface CellProps {
  row: PrRow;
  list: PrTasks;
}

// Status: the one primary indicator, folding mergebot's state, its r+ acknowledgement
// (mbIsRPlus) and the review status into a single pill, in the dash-pr-state palette.
export const STATUS_META: Record<StatusKey, { label: string; cls: string }> = {
  to_review: { label: "To review", cls: "blocked" },
  commented: { label: "Commented", cls: "progress" },
  reviewed: { label: "Reviewed", cls: "progress" },
  rplus: { label: "R+'d", cls: "ready" },
  staged: { label: "Staged", cls: "ready" },
  error: { label: "Error", cls: "blocked" },
  merged: { label: "Merged", cls: "merged" },
  closed: { label: "Closed", cls: "other" },
};

// Odoo's mergebot merges by pushing directly to the target branch and closing
// the PR — it never uses GitHub's own merge button — so GitHub's PR `state`
// for an actually-merged PR is "closed", not "merged". mergebot's own scraped
// state is the one source that gets this right; GitHub's state is only a
// (rare, e.g. someone merged by hand) fallback.
export function isMerged(row: { state?: string }, mbState: string): boolean {
  return row.state === "merged" || mbState === "merged";
}

// whether a forward-port matrix cell's pull is merged, as its title says ("merged
// at …"): known from the matrix alone, without asking mergebot about that PR
export function matrixMerged(pull: { status?: string }): boolean {
  return /^merged\b/i.test(pull.status || "");
}

// whether a forward-port matrix cell's pull was closed without being merged: the
// matrix titles a merged one "merged at …", though GitHub calls both closed
export function matrixClosed(pull: { status?: string }): boolean {
  return /^closed\b/i.test(pull.status || "");
}

// a forward-port matrix row's pulls in one repo, the ones closed unmerged excluded
function forwardPortPulls(fp: ForwardPortRow, github: string): ForwardPortPull[] {
  return (fp.cells || [])
    .flatMap((c) => c.pulls || [])
    .filter((p) => p.github === github && !matrixClosed(p));
}

// "merged" outranks everything else, then "closed" (mergebot's word for closed
// unmerged — GitHub's "closed" covers merged PRs too), "error" (a failed staging) and
// "staged". mbIsRPlus also returns true for those mergebot states, so they must be
// caught first or they'd be misfiled as "rplus".
export function statusKey(
  row: { state?: string; reviewStatus?: ReviewStatus },
  mbState: string,
  mbDetail: string,
): StatusKey {
  if (isMerged(row, mbState)) return "merged";
  if (mbState === "closed") return "closed";
  if (mbState === "error") return "error";
  if (mbState === "staged" || mbState === "staging") return "staged";
  if (mbIsRPlus(mbState, mbDetail)) return "rplus";
  return row.reviewStatus || "to_review";
}

// a target branch's place among versions: 18.0 < saas-18.1 < … < 19.0 < master,
// then any other branch (e.g. a non-Odoo repo's "main"), then not known yet
export function versionRank(version: string): number {
  if (version === "master") return 1e6;
  const match = /^(?:saas-)?(\d+)\.(\d+)$/.exec(version);
  if (match) return Number(match[1]) * 100 + Number(match[2]);
  return version ? 1e7 : 1e8;
}

// the row of a PR, from its info once fetched
export function prRow(
  { github, number }: PrRef,
  info: PullRequestWire | undefined,
  over: Partial<PrRow> = {},
): PrRow {
  const id = prKey(github, number);
  const head = info?.branch || "";
  return {
    id,
    github,
    number,
    // alone in its group (by its own id) until the branch is known, so loading rows
    // never transiently pile into one shared group
    branch: head ? branchGroup(head) : id,
    version: info?.base || "",
    head,
    headUrl: head && info?.head_repo ? repoUrls.fork(github, head, info.head_repo) : "",
    title: info?.title || "",
    body: info?.body || "",
    url: info?.url || repoUrls.pullRequest(github, number),
    state: info?.state || "",
    draft: !!info?.draft,
    conflicting: !!info?.conflicting,
    external: !!info?.external,
    updated: info?.updated_at || "",
    ci: info?.ci?.checks || [],
    loaded: !!info,
    reviewStatus: undefined,
    forwardPort: false,
    previous: 0,
    important: false,
    ...over,
  };
}

// a menu or popover opened against the clicked button
function openMenu<D extends { rect: DOMRect }>(
  name: string,
  ev: MouseEvent,
  detail: Omit<D, "rect">,
): void {
  const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
  appBus.dispatchEvent(new CustomEvent(name, { detail: { rect, ...detail } }));
}

export function openActionMenu(ev: MouseEvent, actions: MenuAction[]): void {
  openMenu<ActionMenuDetail>("action-menu", ev, { actions });
}

const cellProps = {
  row: t.any() as Type<PrRow>, // the t.any() props are not validated at runtime
  list: t.any() as Type<PrTasks>,
};

// ID: the row's PR, GitHub-style (odoo/odoo#123), linking to it, or just the repo of
// a branch without PR
class IdCell extends Component {
  props = useProps(cellProps);
  static template = xml`
    <a t-if="this.props.row.number" class="pr-link" target="_blank" t-att-href="this.props.row.url"
       t-out="this.props.row.id"/>
    <span t-elif="this.props.row.local" class="dim" t-out="this.props.row.github || this.props.row.local.repo"/>`;
}

// Title: the PR's title and draft / requested badges ("No pull request" for a branch
// without PR), or the toggle showing a task's folded previous pull requests
class TitleCell extends Component {
  props = useProps(cellProps);
  reviews = usePlugin(ReviewsPlugin);
  static template = xml`
    <button t-if="this.row.previous" type="button" class="rev-previous"
            t-on-click.stop="() => this.props.list.showPrevious(this.row.branch)"
            t-out="this.previousLabel"/>
    <span t-elif="!this.row.number" class="dim">No pull request</span>
    <span t-else="" class="rev-pr">
      <t t-if="this.row.loaded">
        <span class="rev-pr-title" t-att-title="this.row.title" t-out="this.row.title"/>
        <span t-if="this.row.draft and this.row.state === 'open'" class="pr-state draft">draft</span>
        <span t-if="this.requested" class="pr-state open" title="GitHub lists this PR in your review requests">requested</span>
      </t>
      <span t-else="" class="dim">…</span>
    </span>`;

  get row(): PrRow {
    return this.props.row;
  }

  get previousLabel(): string {
    const n = this.row.previous;
    return `Show ${n} previous pull request${n === 1 ? "" : "s"}`;
  }

  get requested(): boolean {
    return this.reviews.requested().some((p) => p.id === this.row.id);
  }
}

// Branch: the row's own head branch, linking to it on GitHub when pushed, with a
// button copying it, and the dirty badge of a checked-out one.
class BranchCell extends Component {
  static components = { DirtyBadge };
  props = useProps(cellProps);
  copyIcon = m(ICONS.copy);
  static template = xml`
    <span t-if="this.row.head" class="rev-branch">
      <a t-if="this.row.headUrl" class="rev-branch-name" target="_blank" t-att-href="this.row.headUrl"
         t-att-title="'open ' + this.row.head + ' on GitHub'" t-out="this.row.head"/>
      <span t-else="" class="rev-branch-name" t-att-title="this.row.head" t-out="this.row.head"/>
      <button type="button" class="rev-copy" title="copy the branch name"
              t-on-click.stop="() => this.copy()"><t t-out="this.copyIcon"/></button>
      <DirtyBadge t-if="this.row.local?.dirty" path="this.row.local.path" repo="this.row.local.repo"/>
    </span>
    <span t-elif="!this.row.previous" class="brg-dash">—</span>`;

  get row(): PrRow {
    return this.props.row;
  }

  copy(): void {
    navigator.clipboard?.writeText(this.row.head);
  }
}

// Status: the status pill (STATUS_META), then the PR's CI as a "CI" pill colored
// by its checks (PrTasks.ci), a click listing them, each linking to its build (CiMenu)
class StatusCell extends Component {
  props = useProps(cellProps);
  static template = xml`
    <t t-set="status" t-value="this.props.list.statusOf(this.props.row)"/>
    <span t-if="status" class="rev-status">
      <span class="dash-pr-state" t-att-class="this.meta[status].cls"
            t-att-title="this.props.list.mergebotTitle(this.props.row)" t-out="this.meta[status].label"/>
      <t t-set="ci" t-value="this.props.list.ci(this.props.row)"/>
      <button t-if="ci" class="dash-ci rev-ci" t-att-class="ci.cls" t-att-title="ci.title"
              t-on-click.stop="(ev) => this.openCi(ev)"><span class="dash-ci-dot"/>CI</button>
    </span>
    <span t-elif="!this.props.row.previous" class="brg-dash">—</span>`;

  meta = STATUS_META;

  openCi(ev: MouseEvent): void {
    openMenu<CiMenuDetail>("ci-menu", ev, { checks: this.props.row.ci });
  }
}

// Actions: the row kebab, opening the shared floating ActionMenu
class ActionsCell extends Component {
  props = useProps(cellProps);
  kebabIcon = m(ICONS.kebab);
  static template = xml`
    <span class="brg-act">
      <button t-if="this.props.list.actions(this.props.row).length" class="dash-kebab" title="actions"
              t-on-click.stop="(ev) => this.open(ev)"><t t-out="this.kebabIcon"/></button>
    </span>`;

  open(ev: MouseEvent): void {
    openActionMenu(ev, this.props.list.actions(this.props.row));
  }
}

// The view model of a PR list. Built in a component's field initializer (it uses
// plugins and effects), after the fields its options read.
export class PrTasks {
  code = usePlugin(CodePlugin);
  config = usePlugin(ConfigPlugin);
  reviews = usePlugin(ReviewsPlugin);
  stages = usePlugin(TasksPlugin);
  expanded = signal<Set<string>>(new Set()); // the tasks whose previous PRs are shown
  loads = signal(0); // the screen's data loads in flight (spins + disables Refresh)
  sortDir: Signal<SortDir>;
  statusFilter: Signal<string>; // "" = all, "unmerged" = still in flight, or a StatusKey
  options: PrTasksOptions;
  _inFlight = 0;

  constructor(options: PrTasksOptions) {
    this.options = options;
    this.sortDir = signal<SortDir>(options.sort || "");
    this.statusFilter = signal(options.status || "");
    // once a tracked PR's forward-port matrix is known, fetch the info and status of
    // the PRs it names (re-runs as the matrix fills in, e.g. a forward port opens later)
    useEffect(() => {
      const pairs = this._forwardPorts().map(toRef);
      if (!pairs.length) return;
      const open = this._openForwardPorts();
      this.watch(
        Promise.all([
          this.reviews.loadPrInfo(pairs),
          this.code.loadMergebot(open),
          this.options.reviewStatus && this.reviews.loadReviewStatus(open),
        ]),
      );
    });
  }

  // the tracked rows grouped by task, then filtered and sorted task-wise
  tasks = computed((): PrTask[] => {
    const groups = new Map<string, PrRow[]>();
    for (const row of this.options.tracked()) {
      const group = groups.get(row.branch);
      if (group) group.push(row);
      else groups.set(row.branch, [row]);
    }
    const tasks = [...groups]
      .map(([key, tracked]) => this._task(key, tracked))
      .filter((task) => this._matchesStatus(task) && (this.options.filter?.(task) ?? true));
    const dir = this.sortDir();
    if (dir) tasks.sort((a, b) => (a.updated - b.updated) * (dir === "asc" ? 1 : -1));
    return tasks;
  });

  rows = computed((): PrRow[] =>
    this.tasks().flatMap((task) => (this.expanded().has(task.key) ? task.rows : task.folded)),
  );

  // a task's rows: its tracked ones, then — once one is merged — a row per forward
  // port fw-bot opened in that PR's own repo (one closed unmerged is left out), ordered
  // by version then repo. The merged rows of the versions before the latest one are
  // folded behind a "Show N previous pull requests" row — their info is only fetched
  // once shown.
  _task(key: string, tracked: PrRow[]): PrTask {
    const prInfo = this.reviews.prInfo();
    const reviewStatus = this.reviews.reviewStatus();
    const matrices = this.code.mbForwardPorts();
    // a tracked forward-port comes after its source's rows, at its version's
    // place once the matrix lists it
    const listed = tracked.map((row) => ({
      row,
      order: row.head && row.head !== row.branch ? 0.5 : 0,
    }));
    const byId = new Map(listed.map((l) => [l.row.id, l]));
    for (const row of tracked) {
      if (!row.number || !isMerged(row, this.mbState(row))) continue;
      (matrices[row.id] || []).forEach((fp, i) => {
        for (const pull of forwardPortPulls(fp, row.github)) {
          const id = prKey(pull.github, pull.number);
          const known = byId.get(id);
          if (known) {
            known.order = Math.max(known.order, i + 1);
            continue;
          }
          const entry = {
            order: i + 1,
            row: prRow(pull, prInfo[id], {
              branch: key,
              version: fp.branch,
              forwardPort: true,
              reviewStatus: this.options.reviewStatus ? reviewStatus[id] : undefined,
              ...(matrixMerged(pull) && { state: "merged" }),
            }),
          };
          listed.push(entry);
          byId.set(id, entry);
        }
      });
    }
    const repos = (this.config.config.repos || []).map((r) => r.github);
    const rankIn = (list: (string | undefined)[], github: string) => {
      const i = list.indexOf(github);
      return i < 0 ? list.length : i;
    };
    // by version, then community, enterprise, the rest (in config repo order)
    listed.sort(
      (a, b) =>
        versionRank(a.row.version) - versionRank(b.row.version) ||
        rankIn(ODOO_REPOS, a.row.github) - rankIn(ODOO_REPOS, b.row.github) ||
        rankIn(repos, a.row.github) - rankIn(repos, b.row.github) ||
        a.order - b.order,
    );
    const rows = listed.map((l) => l.row);
    return {
      key,
      tracked,
      rows,
      folded: this._fold(key, rows),
      updated: Math.max(...rows.map((r) => Date.parse(r.updated) || 0)),
    };
  }

  _fold(branch: string, rows: PrRow[]): PrRow[] {
    // the latest known Odoo version (master included), not a matrix position:
    // linked chains can start at different versions
    // (an unknown or non-Odoo version ranks above it: never folded)
    const ranks = rows.map((r) => versionRank(r.version));
    const latest = Math.max(...ranks.filter((r) => r <= versionRank("master")));
    const shown = rows.filter((r, i) => ranks[i] >= latest || !isMerged(r, this.mbState(r)));
    const previous = rows.length - shown.length;
    if (!previous) return rows;
    const toggle = prRow({ github: "", number: 0 }, undefined, {
      id: `${branch}|previous`,
      branch,
      previous,
    });
    return [toggle, ...shown];
  }

  // a task stays whole when ANY of its tracked rows has the status (or any row, its
  // forward ports included, is still in flight)
  _matchesStatus(task: PrTask): boolean {
    const status = this.statusFilter();
    if (!status) return true;
    if (status === "unmerged") return task.rows.some((r) => !this._isDone(r));
    return task.tracked.some((r) => this.statusOf(r) === status);
  }

  _isDone(row: PrRow): boolean {
    return ["closed", "merged"].includes(row.state) || isMerged(row, this.mbState(row));
  }

  task(key: string): PrTask | undefined {
    return this.tasks().find((task) => task.key === key);
  }

  showPrevious(branch: string): void {
    this.expanded.set(new Set(this.expanded()).add(branch));
  }

  // where a task may name its odoo.com task: its branch, then its PRs' titles / bodies
  taskTexts({ key, tracked }: PrTask): string[] {
    return [key, ...tracked.map((r) => r.title), ...tracked.map((r) => r.body)];
  }

  // ── a row's status ──

  // mergebot's state for a row's PR; a repo it doesn't follow has GitHub's "closed"
  mbState(row: PrRow): string {
    if (!row.number) return "";
    const closed = row.state === "closed" && this.code.isExternalRepo(row.github);
    return this.code.mergebot()[row.id] || (closed ? "closed" : "");
  }

  // null until known: no PR, its info not loaded, or one closed on GitHub that
  // mergebot hasn't told merged or not
  statusOf(row: PrRow): StatusKey | null {
    const mbState = this.mbState(row);
    if (!row.number || !row.loaded || (row.state === "closed" && !mbState)) return null;
    return statusKey(row, mbState, this.code.mbDetails()[row.id] || "");
  }

  // the status pill's tooltip, e.g. "mergebot: blocked — missing: Review, CI"
  mergebotTitle(row: PrRow): string {
    const state = this.mbState(row);
    const detail = this.code.mbDetails()[row.id];
    return state && `mergebot: ${state}${detail ? ` — missing: ${detail}` : ""}`;
  }

  // an open PR's CI: red if any check failed, else amber if any is running, else
  // green; null until its checks are known, and once it's closed or merged
  ci(row: PrRow): { cls: string; title: string } | null {
    if (!row.ci.length || row.state !== "open" || isMerged(row, this.mbState(row))) return null;
    const states = row.ci.map((c) => c.state);
    if (states.includes("failure")) return { cls: "fail", title: "CI failed" };
    if (states.includes("pending")) return { cls: "run", title: "CI running" };
    return { cls: "pass", title: "CI passed" };
  }

  // ── actions ──

  // a row's menu: its links, then the screen's own actions
  actions(row: PrRow): MenuAction[] {
    return row.previous ? [] : [...this.links(row), ...this.options.menu(row)];
  }

  links(row: PrRow): MenuAction[] {
    const links: MenuAction[] = [];
    if (this.code.isExternalRepo(row.github)) return links;
    if (row.number)
      links.push({
        label: "Open on Mergebot",
        href: this.code.mergebotUrl(row.github, row.number),
      });
    if (row.head && (row.number || row.local?.remote))
      links.push({ label: "Open on Runbot", href: repoUrls.runbotBundle(row.head) });
    return links;
  }

  // ── loading ──

  // counts `load` among the loads in flight until it settles (through a plain
  // field: reading `loads` here would make the calling effects depend on it)
  async watch(load: Promise<unknown>): Promise<void> {
    this.loads.set(++this._inFlight);
    try {
      await load;
    } finally {
      this.loads.set(--this._inFlight);
    }
  }

  // every forward port listed (folded previous ones excluded) — their info needs its
  // own fetch, since what the screen loads only covers its tracked PRs
  _forwardPorts = computed((): PrRow[] => {
    const rows = this.rows().filter((r) => r.forwardPort);
    return [...new Map(rows.map((r) => [r.id, r])).values()];
  });

  // the ones the matrix doesn't already show merged: worth asking mergebot about
  _openForwardPorts(): PrRef[] {
    return this._forwardPorts()
      .filter((r) => r.state !== "merged")
      .map(toRef);
  }

  // re-asks the given PRs' info / mergebot state / review status with those of the
  // forward ports listed, and the tasks' stages, the caches bypassed
  async refresh(prs: { info?: PrRef[]; mergebot: PrRef[]; reviewStatus?: PrRef[] }): Promise<void> {
    const open = this._openForwardPorts();
    const info = [...(prs.info || []), ...this._forwardPorts().map(toRef)];
    await Promise.all([
      this.reviews.loadPrInfo(info, true),
      this.code.refreshStatuses([], [...prs.mergebot, ...open]),
      this.options.reviewStatus &&
        this.reviews.loadReviewStatus([...(prs.reviewStatus || []), ...open], true),
      this.stages.reload(),
    ]);
  }

  // ── RecordList wiring ──

  // a task's rows targeting one version (e.g. its community + enterprise forward
  // ports) form a run, drawn as one block: "rev-run" plus where the row sits in it.
  // Keyed by task too: a PR can be listed in two tasks (tracked in its own, a
  // forward port in another)
  _runs = computed((): Map<string, string> => {
    const runs = new Map<string, string>();
    const rows = this.rows();
    const same = (a: PrRow | undefined, b: PrRow) =>
      !!a && !!b.version && a.branch === b.branch && a.version === b.version;
    rows.forEach((row, i) => {
      const prev = same(rows[i - 1], row);
      const next = same(rows[i + 1], row);
      if (!prev && !next) return;
      runs.set(
        `${row.branch}|${row.id}`,
        ["rev-run", prev ? "" : "rev-run-start", next ? "" : "rev-run-end"].join(" ").trim(),
      );
    });
    return runs;
  });

  rowClass(row: PrRow): string {
    return row.previous ? "rev-fold" : this._runs().get(`${row.branch}|${row.id}`) || "";
  }

  // the Last update header: latest first, oldest first, then the initial order
  sort = {
    key: () => (this.sortDir() ? "updated" : ""),
    dir: () => this.sortDir(),
    toggle: () => {
      const dir = this.sortDir();
      const initial = this.options.sort || "";
      this.sortDir.set(dir === "desc" ? "asc" : dir === "asc" && !initial ? "" : "desc");
    },
  };

  _cell = (row: PrRow): CellProps => ({ row, list: this });
  recordset = recordset(this.rows, [
    { name: "version", label: "Version", get: (r) => r.version || "—" },
    { name: "id", label: "ID", component: IdCell, cellProps: this._cell },
    { name: "title", label: "Title", component: TitleCell, cellProps: this._cell },
    { name: "branch", label: "Branch", component: BranchCell, cellProps: this._cell },
    {
      name: "updated",
      label: "Last update",
      class: "pr-updated",
      sortable: true,
      get: (r) => (r.updated ? timeAgo(r.updated) : "—"),
      title: (r) => r.updated,
    },
    { name: "status", label: "Status", component: StatusCell, cellProps: this._cell },
    { name: "act", label: "", component: ActionsCell, cellProps: this._cell },
  ]);
}

const ODOO_REPOS = ["odoo/odoo", "odoo/enterprise"];

const toRef = ({ github, number }: PrRef): PrRef => ({ github, number });

// The table itself, or why there's none. The "group-actions" slot (given the `task`)
// adds the screen's controls to a group's header; `selection` (the selected groups'
// branches) adds a checkbox to it.
export class PrList extends Component {
  static components = { RecordList, TaskButton };
  props = useProps({
    list: t.any() as Type<PrTasks>, // the t.any() props are not validated at runtime
    stateKey: t.string(),
    error: t.string(),
    empty: t.string(),
    selection: (t.any() as Type<Signal<Set<string>>>).optional(),
    slots: t.any().optional(),
  });

  contributorIcon = m(ICONS.contributor);
  static template = xml`
    <div t-if="this.props.error" class="dim br-empty" t-out="'Failed to load: ' + this.props.error"/>
    <div t-elif="!this.props.list.tasks().length" class="dim br-empty" t-out="this.props.empty"/>
    <div t-else="" class="br-card">
      <div class="brg-table rev-table pr-list">
        <RecordList recordset="this.props.list.recordset" groupBy="this.groupBy" rowKey="this.rowKey" rowClass="this.rowClass"
                    collapsible="true" stateKey="this.props.stateKey" sort="this.props.list.sort">
          <t t-set-slot="group-header" t-slot-scope="scope">
            <t t-set="key" t-value="scope.g.key"/>
            <t t-set="task" t-value="this.props.list.task(key)"/>
            <t t-if="this.props.selection">
              <input type="checkbox" class="br-select" t-att-checked="this.props.selection().has(key)"
                     t-on-change="() => this.toggleSelect(key)" title="select this branch for batch actions"/>
              <span class="rl-group-label select-toggle" t-on-click="() => this.toggleSelect(key)" t-out="key"/>
            </t>
            <span t-else="" class="rl-group-label" t-out="key"/>
            <t t-if="task">
              <span t-if="task.tracked.some((r) => r.external)" class="rev-external"
                    title="opened by someone outside the organization"><t t-out="this.contributorIcon"/></span>
              <TaskButton texts="this.props.list.taskTexts(task)"/>
              <span class="rl-group-count" t-out="'(' + task.rows.length + ')'"/>
              <t t-call-slot="group-actions" task="task"/>
            </t>
          </t>
        </RecordList>
      </div>
    </div>`;

  groupBy = (row: PrRow): string => row.branch;
  // two configured repos may share a GitHub slug, so each have a branch with the same PR
  rowKey = (row: PrRow): string => `${row.local?.repo || ""}|${row.id}`;
  rowClass = (row: PrRow): string =>
    [
      this.props.list.rowClass(row),
      row.local?.active && "active",
      this.props.selection?.().has(row.branch) && "row-sel",
    ]
      .filter(Boolean)
      .join(" ");

  toggleSelect(key: string): void {
    const selection = this.props.selection!; // only bound with a selection
    const next = new Set(selection());
    if (!next.delete(key)) next.add(key);
    selection.set(next);
  }
}

// The status filter: every status the list can show
export class StatusFilter extends Component {
  props = useProps({
    list: t.any() as Type<PrTasks>,
  });

  static template = xml`
    <select t-att-value="this.props.list.statusFilter()" title="filter by status"
            t-on-change="ev => this.props.list.statusFilter.set(ev.target.value)">
      <option value="">All</option>
      <option value="unmerged">All (except merged)</option>
      <option t-foreach="this.statuses" t-as="s" t-key="s[0]" t-att-value="s[0]" t-out="s[1].label"/>
    </select>`;

  get statuses(): [string, { label: string }][] {
    const reviewed = this.props.list.options.reviewStatus;
    return Object.entries(STATUS_META).filter(
      ([key]) => reviewed || !["commented", "reviewed"].includes(key),
    );
  }
}

// The "updated…" stamp and the Refresh button, spinning while `busy`
export class RefreshControl extends Component {
  props = useProps({
    at: t.number(), // the last load (ms), 0 for none
    busy: t.boolean(),
    refresh: t.function(),
  });

  refreshIcon = m(ICONS.refresh);
  static template = xml`
    <span class="meta" t-out="this.stamp"/>
    <button class="pbtn rev-refresh" t-att-disabled="this.props.busy" t-on-click="() => this.props.refresh()">
      <span t-if="this.props.busy" class="rev-refresh-spin"/>
      <t t-else="" t-out="this.refreshIcon"/>
      Refresh
    </button>`;

  get stamp(): string {
    if (this.props.busy) return "refreshing…";
    return this.props.at ? `updated ${timeAgo(new Date(this.props.at).toISOString())}` : "";
  }
}
