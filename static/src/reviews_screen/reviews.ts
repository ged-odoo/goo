// Reviews: a curated watchlist of other people's PRs to review, r+, and follow
// through to merge (config.reviews). One row per tracked PR, plus one per forward
// port once it's merged, grouped by branch name (a forward-port under its source
// branch's, see branchGroup) — the cross-repo convention a
// multi-repo task always shares — so a task spanning several repos gets one group
// with a single "create workspace for this task" action that
// resolves every repo's branch at once (createWorkspaceFromPRs,
// workspaces_screen/dialogs.ts).

import { Component, computed, usePlugin, signal, useEffect, xml } from "@odoo/owl";
import { CodePlugin } from "../core/code_plugin.ts";
import { TaskButton } from "../core/task_button.ts";
import { TasksPlugin } from "../core/tasks_plugin.ts";
import { ConfigPlugin } from "../core/config_plugin.ts";
import { DatabasePlugin } from "../core/database_plugin.ts";
import { DialogPlugin } from "../core/dialog_plugin.ts";
import { EventLogPlugin } from "../core/event_log_plugin.ts";
import { RouterPlugin } from "../core/router_plugin.ts";
import { WorkspacePlugin } from "../core/workspace_plugin.ts";
import { ClaudePlugin } from "../workspaces_screen/claude_plugin.ts";
import { ReviewsPlugin } from "../core/reviews_plugin.ts";
import { ReviewPanel } from "./review_panel.ts";
import { appBus, ICONS, m } from "../core/common.ts";
import { timeAgo, reviewScoreClass } from "../core/utils.ts";
import { Panel } from "../core/panel.ts";
import { RecordList, recordset } from "../core/recordset.ts";
import {
  createReviewWorkspace,
  createWorkspaceFromPRs,
  runClaudeRebase,
  runClaudeReview,
  syncReviewWorktree,
  REVIEW_CATEGORY,
} from "../workspaces_screen/dialogs.ts";
import type { ReviewRow } from "./cells.ts";
import type { RequestedPr } from "../core/reviews_plugin.ts";
import type { CiCheck, PullRequestWire } from "../core/models.ts";
import type { PrRef } from "../core/code_plugin.ts";
import type { RepoConfig, WorkspaceConfig } from "../core/config.ts";
import { branchGroup } from "../core/config.ts";
import type { PrTarget } from "../workspaces_screen/dialogs.ts";
import { ActionsCell } from "../branches_screen/cells.ts";
import type { ActionMenuDetail, CiMenuDetail, MenuAction } from "../core/menus.ts";
import {
  BranchCell,
  RequestedPrCell,
  RequestedStatusCell,
  TrackCell,
  forwardPortPulls,
  isMerged,
  matrixMerged,
  IdCell,
  StatusCell,
  TitleCell,
  type StatusKey,
  statusKey,
  taskClosed,
} from "./cells.ts";

// a workspace target whose PR's repo is configured with a local checkout
type RepoTarget = PrTarget & { repo: RepoConfig };

// a task: the tracked rows sharing one branch name
interface ReviewGroup {
  key: string; // the branch
  rows: ReviewRow[];
}

const REQUEST_QUERY_KEY = "goo-review-requests-query";
const DEFAULT_REQUEST_QUERY =
  "review-requested:@me state:open archived:false label:framework-js-review";

// the untrack dialogs' warning about what _cleanUpUntracked deletes
const UNTRACK_CLEANUP =
  "This also deletes the review workspace with its database, and the local branches " +
  "whose commits are all on their PR.";

function readRequestQuery(): string {
  try {
    return localStorage.getItem(REQUEST_QUERY_KEY) || DEFAULT_REQUEST_QUERY;
  } catch {
    return DEFAULT_REQUEST_QUERY;
  }
}

// a pasted GitHub PR URL or "owner/repo#123" shorthand → {github, number}, or null
export function parsePrRef(text: string): PrRef | null {
  const url = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(text);
  if (url) return { github: url[1], number: Number(url[2]) };
  const short = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text.trim());
  if (short) return { github: short[1], number: Number(short[2]) };
  return null;
}

// a target branch's place among versions: 18.0 < saas-18.1 < … < 19.0 < master,
// then any other branch (e.g. a non-Odoo repo's "main"), then not known yet
export function versionRank(version: string): number {
  if (version === "master") return 1e6;
  const match = /^(?:saas-)?(\d+)\.(\d+)$/.exec(version);
  if (match) return Number(match[1]) * 100 + Number(match[2]);
  return version ? 1e7 : 1e8;
}

export class ReviewsScreen extends Component {
  static components = { Panel, RecordList, TaskButton };
  static template = xml`
    <section>
      <Panel title="'Reviews'">
        <t t-set-slot="title-extra">
          <div class="panel-inline-actions">
            <span class="sub" t-out="this.count"/>
          </div>
        </t>
        <t t-set-slot="top-middle">
          <form class="rev-add" t-on-submit.prevent="() => this.addPr()">
            <input type="text" t-att-value="this.addPrText()" autocomplete="off"
                   placeholder="PR URL or owner/repo#123"
                   t-on-input="ev => this.addPrText.set(ev.target.value)"/>
            <button type="submit" class="pbtn">Add PR</button>
          </form>
          <span t-if="this.addPrNote()" class="dim rev-add-note" t-out="this.addPrNote()"/>
          <select t-att-value="this.statusFilter()" t-on-change="ev => this.statusFilter.set(ev.target.value)" title="filter by status">
            <option value="">All</option>
            <option value="to_review">To review</option>
            <option value="commented">Commented</option>
            <option value="reviewed">Reviewed</option>
            <option value="rplus">R+'d</option>
            <option value="staged">Staged</option>
            <option value="merged">Merged</option>
            <option value="closed">Closed</option>
          </select>
          <label class="rev-chk" title="show the PRs opened from outside the organization">
            <input type="checkbox" t-att-checked="this.showExternal()" t-on-change="() => this.showExternal.set(!this.showExternal())"/>External
          </label>
        </t>
        <t t-set-slot="top-right">
          <span class="meta" t-out="this.stamp"/>
          <button t-if="this.closedTasks().length" class="pbtn danger" t-on-click="() => this.untrackAllClosed()">Untrack all closed (<t t-out="this.closedTasks().length"/>)</button>
          <button class="pbtn rev-refresh" t-att-disabled="this.loads() > 0" t-on-click="() => this.refresh()">
            <span t-if="this.loads() > 0" class="rev-refresh-spin"/>
            <t t-else="" t-out="this.refreshIcon"/>
            Refresh
          </button>
        </t>
      </Panel>
      <div t-if="this.config.config.review_requests" class="rq-bar">
        <b>Requested of you</b>
        <span class="sub" t-out="this.requestedCount"/>
        <input class="rq-query" type="text" t-att-value="this.requestQuery()" spellcheck="false"
               title="GitHub PR search"
               t-on-change="ev => this.setRequestQuery(ev.target.value)"/>
        <button class="pbtn" t-on-click="() => this.loadRequested()">Search</button>
        <button class="pbtn" t-att-disabled="!this.untrackedRequested().length" t-on-click="() => this.trackAllRequested()">Track all</button>
      </div>
      <div class="content br-fill">
        <div t-if="this.showRequested" class="br-card rq-card">
          <div class="brg-table rev-table rev-requested">
            <RecordList recordset="this.requestedRs"/>
          </div>
        </div>
        <div t-if="this.config.config.review_requests and this.reviews.requestedError()" class="dim br-empty" t-out="this.reviews.requestedError()"/>
        <div t-if="this.reviews.error()" class="dim br-empty" t-out="'Failed to load: ' + this.reviews.error()"/>
        <div t-elif="!this.groupsView().length" class="dim br-empty">No PRs tracked yet — paste one above.</div>
        <div t-else="" class="br-card">
          <div class="brg-table rev-table rev-queue">
            <RecordList recordset="this.rs" groupBy="this.groupByBranch" rowClass="this.rowClass"
                        collapsible="true" stateKey="'goo-review-queue-collapsed'">
              <t t-set-slot="group-header" t-slot-scope="scope">
                <t t-set="task" t-value="this.taskOf(scope.g.key)"/>
                <span class="rl-group-label" t-out="scope.g.key"/>
                <span t-if="task.some((r) => r.external)" class="rev-external"
                      title="opened by someone outside the organization"><t t-out="this.contributorIcon"/></span>
                <TaskButton texts="this.taskTexts(task)"/>
                <span class="rl-group-count" t-out="'(' + this.taskPrCount(task) + ')'"/>
                <button class="rev-important" t-att-class="{on: this.isImportant(task)}"
                        t-att-title="this.isImportant(task) ? 'unflag as important' : 'flag as important'"
                        t-on-click.stop="(ev) => this.toggleImportant(task)"><t t-out="this.warningIcon"/></button>
                <button class="rev-review" t-att-class="this.reviewStateFor(scope.g.key)"
                        t-att-title="this.reviewTitleFor(scope.g.key)"
                        t-on-click.stop="(ev) => this.onReviewIconClick(task)">
                  <t t-out="this.claudeIcon"/>
                  <span t-if="this.reviewScoreFor(scope.g.key) !== null" class="rev-score"
                        t-att-class="this.scoreClass(this.reviewScoreFor(scope.g.key))"
                        t-out="this.reviewScoreFor(scope.g.key)"/>
                </button>
                <button class="dash-kebab" title="task actions" t-on-click.stop="(ev) => this.openGroupMenu(ev, task)"><t t-out="this.kebabIcon"/></button>
              </t>
            </RecordList>
          </div>
        </div>
      </div>
    </section>`;

  code = usePlugin(CodePlugin);
  tasks = usePlugin(TasksPlugin);
  config = usePlugin(ConfigPlugin);
  db = usePlugin(DatabasePlugin);
  dialogs = usePlugin(DialogPlugin);
  eventLog = usePlugin(EventLogPlugin);
  router = usePlugin(RouterPlugin);
  wt = usePlugin(WorkspacePlugin);
  claude = usePlugin(ClaudePlugin);
  reviews = usePlugin(ReviewsPlugin);
  refreshIcon = m(ICONS.refresh);
  kebabIcon = m(ICONS.kebab);
  warningIcon = m(ICONS.warning);
  claudeIcon = m(ICONS.claude);
  contributorIcon = m(ICONS.contributor);
  addPrText = signal("");
  addPrNote = signal("");
  statusFilter = signal(""); // "" = all
  showExternal = signal(true); // false hides the PRs opened from outside the organization
  requestQuery = signal(readRequestQuery());
  loads = signal(0); // the screen's data loads in flight (spins + disables Refresh)
  _inFlight = 0;

  // the requested PRs the External checkbox lets through
  visibleRequested = computed((): RequestedPr[] =>
    this.reviews.requested().filter((p) => this.showExternal() || !p.external),
  );

  // the visible requested PRs not yet on the watchlist
  untrackedRequested = computed((): RequestedPr[] => {
    const tracked = new Set((this.config.config.reviews || []).map((r) => r.id));
    return this.visibleRequested().filter((p) => !tracked.has(`${p.github}#${p.number}`));
  });

  // one row per tracked {id, github, number}, enriched with fetched PR info +
  // review status once they've loaded (loaded=false until then).
  allRows = computed((): ReviewRow[] => {
    const tracked = this.config.config.reviews || [];
    const prInfo = this.reviews.prInfo();
    const reviewStatus = this.reviews.reviewStatus();
    return tracked.map((t) => {
      const info = prInfo[t.id];
      return {
        id: t.id,
        github: t.github,
        number: t.number,
        // the task key: the head branch, a forward-port's being its source
        // branch's (branchGroup). Groups alone (by its own id) until the branch
        // is known, so loading rows never transiently pile into one shared group
        branch: info?.branch ? branchGroup(info.branch) : t.id,
        version: info?.base || "",
        head: info?.branch || "",
        headUrl: this._branchUrl(info),
        forwardPort: false,
        previous: 0,
        title: info?.title || "",
        url: info?.url || `https://github.com/${t.github}/pull/${t.number}`,
        state: info?.state || "",
        draft: info?.draft || false,
        conflicting: !!info?.conflicting,
        external: !!info?.external,
        loaded: !!info,
        reviewStatus: reviewStatus[t.id],
        important: !!t.important,
      };
    });
  });

  // grouped by branch, filtered group-wise (a task stays visible if ANY of its
  // PRs matches the selected status) — same pattern as Branches & PRs. Unchecking
  // External hides a task as soon as one of its PRs is external (it carries the icon).
  groupsView = computed((): ReviewGroup[] => {
    const byBranch = new Map<string, ReviewRow[]>();
    for (const row of this.allRows()) {
      let group = byBranch.get(row.branch);
      if (!group) byBranch.set(row.branch, (group = []));
      group.push(row);
    }
    const status = this.statusFilter();
    const showExternal = this.showExternal();
    return [...byBranch.entries()]
      .map(([key, rows]) => ({ key, rows }))
      .filter((g) => !status || g.rows.some((r) => this._statusKey(r) === status))
      .filter((g) => showExternal || !g.rows.some((r) => r.external));
  });

  rows = (): ReviewRow[] => this.groupsView().flatMap((g) => this.taskRows(g.rows));
  groupByBranch = (row: ReviewRow): string => row.branch;

  // a task's rows as listed: its tracked PRs, then — once one is merged — a row
  // per forward port fw-bot opened in that PR's own repo (one closed unmerged is
  // left out), ordered by version (the matrix's branch order) then repo.
  // The merged rows of the versions before the latest one with a PR are folded
  // behind a "Show N previous pull requests" row (see expandedTasks) — their info
  // is only fetched once shown.
  taskRows(tracked: ReviewRow[]): ReviewRow[] {
    const prInfo = this.reviews.prInfo();
    const reviewStatus = this.reviews.reviewStatus();
    // a tracked forward-port comes after its source's rows, at its version's
    // place once the matrix lists it
    const listed: { row: ReviewRow; order: number }[] = tracked.map((row) => ({
      row,
      order: row.head && row.head !== row.branch ? 0.5 : 0,
    }));
    const byId = new Map(listed.map((l) => [l.row.id, l]));
    for (const row of tracked) {
      const key = `${row.github}#${row.number}`;
      if (!isMerged(row, this.code.mergebot()[key] || "")) continue;
      (this.code.mbForwardPorts()[key] || []).forEach((fp, i) => {
        const base = {
          ...row,
          version: fp.branch,
          forwardPort: true,
          conflicting: false,
          important: false,
        };
        for (const pull of forwardPortPulls(fp, row.github)) {
          const id = `${pull.github}#${pull.number}`;
          const known = byId.get(id);
          if (known) {
            known.order = Math.max(known.order, i + 1);
            continue;
          }
          const info = prInfo[id];
          const entry = {
            order: i + 1,
            row: {
              ...base,
              id,
              number: pull.number,
              head: info?.branch || "",
              headUrl: this._branchUrl(info),
              title: info?.title || "",
              url: info?.url || this.code.pullRequestUrl(pull.github, pull.number),
              state: matrixMerged(pull) ? "merged" : info?.state || "",
              draft: info?.draft || false,
              external: !!info?.external,
              loaded: !!info,
              reviewStatus: reviewStatus[id],
              previous: 0,
            },
          };
          listed.push(entry);
          byId.set(id, entry);
        }
      });
    }
    const repos = (this.config.config.repos || []).map((r) => r.github);
    const repoOrder = (github: string) => {
      const i = repos.indexOf(github);
      return i < 0 ? repos.length : i;
    };
    const odooRank = (github: string) => {
      const i = ["odoo/odoo", "odoo/enterprise"].indexOf(github);
      return i < 0 ? 2 : i;
    };
    // by version, then community, enterprise, the rest (in config repo order)
    listed.sort(
      (a, b) =>
        versionRank(a.row.version) - versionRank(b.row.version) ||
        odooRank(a.row.github) - odooRank(b.row.github) ||
        repoOrder(a.row.github) - repoOrder(b.row.github) ||
        a.order - b.order,
    );
    // the latest known Odoo version (master included), not a matrix position:
    // linked chains can start at different versions
    // (an unknown or non-Odoo version ranks above it: never folded)
    const rank = (l: { row: ReviewRow }) => versionRank(l.row.version);
    const latest = Math.max(...listed.map(rank).filter((r) => r <= versionRank("master")));
    const isPrevious = (l: { row: ReviewRow; order: number }) =>
      rank(l) < latest && isMerged(l.row, this.code.mergebot()[l.row.id] || "");
    const previous = listed.filter(isPrevious).length;
    const branch = tracked[0].branch;
    if (!previous || this.expandedTasks().has(branch)) return listed.map((l) => l.row);
    const toggle: ReviewRow = {
      ...tracked[0],
      id: `${branch}|previous`,
      github: "",
      number: 0,
      version: "",
      head: "",
      headUrl: "",
      title: "",
      url: "",
      state: "",
      draft: false,
      conflicting: false,
      external: false,
      loaded: false,
      reviewStatus: undefined,
      important: false,
      forwardPort: true,
      previous,
    };
    return [toggle, ...listed.filter((l) => !isPrevious(l)).map((l) => l.row)];
  }

  // every PR a task lists: its tracked PRs and forward ports, folded ones included
  taskPrCount(tracked: ReviewRow[]): number {
    return this.taskRows(tracked).reduce((n, row) => n + (row.previous || (row.number ? 1 : 0)), 0);
  }

  // the tasks whose previous pull requests are shown (taskRows)
  expandedTasks = signal<Set<string>>(new Set());

  showPrevious(branch: string): void {
    this.expandedTasks.set(new Set(this.expandedTasks()).add(branch));
  }

  // a PR's head branch on GitHub, in the repo it lives in ("" until known)
  _branchUrl(info: PullRequestWire | undefined): string {
    if (!info?.branch || !info.head_repo) return "";
    return `https://github.com/${info.head_repo}/tree/${encodeURIComponent(info.branch)}`;
  }

  // a task's rows targeting one version (e.g. its community + enterprise forward
  // ports) form a run, drawn as one block: "rev-run" plus where the row sits in it
  versionRuns = computed((): Map<string, string> => {
    const runs = new Map<string, string>();
    const rows = this.rows();
    const same = (a: ReviewRow | undefined, b: ReviewRow) =>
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

  // keyed by task too: a PR can be listed in two tasks (tracked in its own, a
  // forward port in another), and every task can have an "odoo/odoo@master"
  // a row's classes: its version run, or "rev-fold" for the previous-PRs toggle
  rowClass = (row: ReviewRow): string =>
    row.previous ? "rev-fold" : this.versionRuns().get(`${row.branch}|${row.id}`) || "";

  // a task's tracked rows (the ones its header acts on), shown or folded
  taskOf(branch: string): ReviewRow[] {
    return this.groupsView().find((g) => g.key === branch)?.rows || [];
  }

  // every forward port listed (folded previous ones excluded) — their info
  // needs its own fetch, since the tracked row's own fetch only covers the row's
  // own PR, not what its forward-port matrix names. `merged`: per the matrix.
  forwardPortPairs = computed((): (PrRef & { merged: boolean })[] => {
    const seen = new Set<string>();
    const pairs: (PrRef & { merged: boolean })[] = [];
    for (const row of this.rows()) {
      if (!row.forwardPort || !row.number || seen.has(row.id)) continue;
      seen.add(row.id);
      pairs.push({ github: row.github, number: row.number, merged: row.state === "merged" });
    }
    return pairs;
  });

  // the PRs whose mergebot state and review status are still worth asking: an
  // open tracked PR (a merged one is just "Merged"), a forward port the matrix
  // doesn't already show merged
  _openTracked(tracked: readonly PrRef[]): PrRef[] {
    const prInfo = this.reviews.prInfo();
    return tracked.filter((t) => prInfo[`${t.github}#${t.number}`]?.state === "open");
  }

  _openForwardPorts(): PrRef[] {
    return this.forwardPortPairs()
      .filter((p) => !p.merged)
      .map(({ github, number }) => ({ github, number }));
  }

  _cell = (row: ReviewRow): { row: ReviewRow; screen: ReviewsScreen } => ({ row, screen: this });
  rs = recordset(this.rows, [
    {
      name: "version",
      label: "Version",
      get: (r) => r.version || "—",
    },
    { name: "id", label: "ID", component: IdCell, cellProps: this._cell },
    { name: "title", label: "Title", component: TitleCell, cellProps: this._cell },
    { name: "branch", label: "Branch", component: BranchCell, cellProps: this._cell },
    { name: "status", label: "Status", component: StatusCell, cellProps: this._cell },
    { name: "act", label: "", component: ActionsCell, cellProps: this._cell },
  ]);

  // counts `load` among the loads in flight until it settles (through a plain
  // field: reading `loads` here would make the calling effects depend on it)
  async _watch(load: Promise<unknown>): Promise<void> {
    this.loads.set(++this._inFlight);
    try {
      await load;
    } finally {
      this.loads.set(--this._inFlight);
    }
  }

  // the cached data shows at once; these loads revalidate it (ReviewsPlugin,
  // CodePlugin.loadMergebot) and only ask what's unknown or not yet re-asked
  setup(): void {
    this._watch(this.loadRequested());
    useEffect(() => {
      const tracked = this.config.config.reviews || [];
      if (!tracked.length) return;
      this._watch(
        Promise.all([
          this.reviews.loadPrInfo(tracked),
          this.reviews.loadReviewStatus(this._openTracked(tracked)),
          this.code.loadMergebot(tracked),
        ]),
      );
    });
    // once a tracked PR's forward-port matrix is known, fetch those PRs' own
    // info and status too (re-runs as the matrix fills in, e.g. a forward-port
    // opens later)
    useEffect(() => {
      const pairs = this.forwardPortPairs();
      if (!pairs.length) return;
      const open = this._openForwardPorts();
      this._watch(
        Promise.all([
          this.reviews.loadPrInfo(pairs),
          this.code.loadMergebot(open),
          this.reviews.loadReviewStatus(open),
        ]),
      );
    });
    // seed each visible task's review status from the backend once (ClaudePlugin.prime
    // is itself a one-shot fetch, guarded internally) — after that, live SSE "claude"
    // events keep it current reactively (ClaudePlugin.apply is wired globally, not
    // just while the Workspaces screen is mounted), so the group-header icon reflects
    // "running"/"done" without any polling here.
    useEffect(() => {
      for (const g of this.groupsView()) {
        const ws = this.reviewWorkspaceFor(g.key);
        if (ws) this.claude.prime(ws.id);
      }
    });
  }

  _statusKey(row: ReviewRow): StatusKey {
    const key = `${row.github}#${row.number}`;
    return statusKey(row, this.code.mergebot()[key] || "", this.code.mbDetails()[key] || "");
  }

  _repoLabel(github: string): string {
    const repo = (this.config.config.repos || []).find((r) => r.github === github);
    return repo ? repo.id : github;
  }

  // a row's PR's CI checks, as a "CI" pill next to its status: red if any check
  // failed, else amber if any is running, else green; null until that PR's checks
  // are known, and once it's closed or merged
  rowCi(row: ReviewRow): { cls: string; title: string; checks: CiCheck[] } | null {
    if (row.state !== "open" || this._statusKey(row) === "merged") return null;
    const checks = (row.number && this.reviews.prInfo()[row.id]?.ci?.checks) || [];
    if (!checks.length) return null;
    const states = checks.map((c) => c.state);
    const [cls, title] = states.includes("failure")
      ? ["fail", "CI failed"]
      : states.includes("pending")
        ? ["run", "CI running"]
        : ["pass", "CI passed"];
    return { cls, title, checks };
  }

  openCiMenu(ev: MouseEvent, checks: CiCheck[]): void {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the CI pill
    appBus.dispatchEvent(new CustomEvent<CiMenuDetail>("ci-menu", { detail: { rect, checks } }));
  }

  // a task (group of rows) is "important" if any of its PRs is flagged
  isImportant(rows: ReviewRow[]): boolean {
    return rows.some((r) => r.important);
  }

  toggleImportant(rows: ReviewRow[]): void {
    this.reviews.toggleImportant(
      this.config,
      rows.map((r) => r.id),
    );
  }

  // the tracked PRs the filters (status, External) let through
  get count(): string {
    const n = this.groupsView().reduce((sum, g) => sum + g.rows.length, 0);
    return `${n} PR${n === 1 ? "" : "s"}`;
  }

  get stamp(): string {
    if (this.loads()) return "refreshing…";
    return this.reviews.at() ? `updated ${timeAgo(new Date(this.reviews.at()).toISOString())}` : "";
  }

  get requestedCount(): string {
    const n = this.untrackedRequested().length;
    return n ? `${n} new` : "nothing new";
  }

  isTracked(pr: RequestedPr): boolean {
    return (this.config.config.reviews || []).some((r) => r.id === pr.id);
  }

  // a watchlist row GitHub still lists as waiting for my review
  isRequested(row: ReviewRow): boolean {
    return this.reviews.requested().some((p) => p.id === row.id);
  }

  get showRequested(): boolean {
    return this.config.config.review_requests && this.visibleRequested().length > 0;
  }

  _requestCell = (pr: RequestedPr): { pr: RequestedPr; screen: ReviewsScreen } => ({
    pr,
    screen: this,
  });

  requestedRs = recordset(
    () => this.visibleRequested(),
    [
      { name: "repo", label: "Repo", get: (p) => this._repoLabel(p.github) },
      { name: "pr", label: "PR", component: RequestedPrCell, cellProps: this._requestCell },
      {
        name: "status",
        label: "Status",
        component: RequestedStatusCell,
        cellProps: this._requestCell,
      },
      { name: "author", label: "Author", get: (p) => p.author },
      { name: "when", label: "Updated", get: (p) => timeAgo(p.updated_at) },
      { name: "act", label: "", component: TrackCell, cellProps: this._requestCell },
    ],
  );

  // force=true (Refresh) re-asks the status of every requested PR, bypassing the caches
  async loadRequested(force = false): Promise<void> {
    if (!this.config.config.review_requests) return;
    await this.reviews.loadRequested(this.requestQuery(), force);
    const requested = this.reviews.requested();
    if (force) this.code.refreshStatuses([], requested);
    else this.code.loadMergebot(requested);
  }

  setRequestQuery(text: string): void {
    const query = text.trim() || DEFAULT_REQUEST_QUERY;
    this.requestQuery.set(query);
    try {
      localStorage.setItem(REQUEST_QUERY_KEY, query);
    } catch {
      /* storage unavailable: the query just isn't remembered */
    }
    this.loadRequested();
  }

  trackRequested(pr: RequestedPr): Promise<void> {
    return this.trackRef({ github: pr.github, number: pr.number });
  }

  // one at a time: each track may create a workspace (auto_workspace_on_review)
  async trackAllRequested(): Promise<void> {
    for (const pr of this.untrackedRequested()) await this.trackRequested(pr);
  }

  async addPr(): Promise<void> {
    const text = this.addPrText().trim();
    if (!text) return;
    const ref = parsePrRef(text);
    if (!ref) {
      this.addPrNote.set("paste a GitHub PR URL or owner/repo#123");
      return;
    }
    this.addPrText.set("");
    await this.trackRef(ref);
  }

  // tracks the PR a forward-port chain starts from, not the forward port itself:
  // the task's other versions are listed as its forward-port rows
  async trackRef(pasted: PrRef): Promise<void> {
    const { source, linked } = await this.reviews.findLinked(pasted);
    const ref = source || pasted;
    const isSource = ref.github === pasted.github && ref.number === pasted.number;
    const added = this.reviews.track(this.config, ref.github, ref.number);
    const via = isSource ? "" : `forward port of ${ref.github}#${ref.number}, `;
    if (!added) {
      this.addPrNote.set(`${via}already tracked`);
      return;
    }
    this.addPrNote.set(isSource ? "" : `tracked its source, ${ref.github}#${ref.number}`);
    const { branch, siblings } = await this.discoverSiblings(ref, linked);
    if (branch && this.config.config.auto_workspace_on_review) {
      const targets = [ref, ...siblings]
        .map((p) => ({ repo: this._repoFor(p.github), pull: p }))
        .filter((t): t is RepoTarget => !!(t.repo && t.repo.path));
      if (targets.length) {
        const wsId =
          this.reviewWorkspaceFor(branch)?.id ||
          (await createReviewWorkspace(this._dialogPlugins(), targets));
        if (wsId && this.config.config.auto_claude_review) {
          await this._runReviewIfNeeded(wsId, branch);
        }
      }
    }
  }

  // once a PR is tracked, track its related PRs in every OTHER configured repo
  // too — so adding one PR of a multi-repo task picks up the rest automatically:
  // the PR on the same branch (the cross-repo task convention) and `linked`, the
  // PRs mergebot batches with it. Returns the resolved branch (null if it couldn't
  // be resolved at all) and the newly-tracked siblings, so addPr can also drive
  // auto-workspace-creation.
  async discoverSiblings(
    ref: PrRef,
    linked: PrRef[],
  ): Promise<{ branch: string | null; siblings: PrRef[] }> {
    const otherRepos = new Set(
      (this.config.config.repos || [])
        .map((r) => r.github)
        .filter((github) => github && github !== ref.github),
    );
    const info = await this.reviews.fetchOne(ref);
    const branch = info?.branch || null;
    const sameBranch =
      branch && otherRepos.size
        ? await this.reviews.findSiblings([...otherRepos].map((github) => ({ github, branch })))
        : [];
    const track = (prs: PrRef[]): PrRef[] =>
      prs
        .filter((s) => otherRepos.has(s.github))
        .filter((s) => this.reviews.track(this.config, s.github, s.number))
        .map((s) => ({ github: s.github, number: s.number }));
    const onBranch = track(sameBranch);
    const onMergebot = track(linked);
    const found = [
      onBranch.length && `${onBranch.length} on "${branch}"`,
      onMergebot.length && `${onMergebot.length} on mergebot`,
    ].filter(Boolean);
    if (found.length) {
      const note = this.addPrNote();
      this.addPrNote.set(`${note ? `${note}; ` : ""}related PRs found: ${found.join(", ")}`);
    }
    return { branch, siblings: [...onBranch, ...onMergebot] };
  }

  async refresh(): Promise<void> {
    const tracked = this.config.config.reviews || [];
    const fpPairs = this.forwardPortPairs().map(({ github, number }) => ({ github, number }));
    const openFw = this._openForwardPorts();
    await this._watch(
      Promise.all([
        this.loadRequested(true),
        this.reviews.loadPrInfo([...tracked, ...fpPairs], true),
        this.reviews.loadReviewStatus([...this._openTracked(tracked), ...openFw], true),
        this.code.refreshStatuses([], [...tracked, ...openFw]),
        this.tasks.reload(),
      ]),
    );
  }

  _dialogPlugins() {
    return {
      config: this.config,
      dialogs: this.dialogs,
      db: this.db,
      code: this.code,
      eventLog: this.eventLog,
      wt: this.wt,
      claude: this.claude,
    };
  }

  // a row's repo — resolved from its github slug against configured repos (a
  // tracked PR whose repo isn't configured locally has no checkout to branch)
  _repoFor(github: string): RepoConfig | null {
    return (this.config.config.repos || []).find((r) => r.github === github) || null;
  }

  // {repo, pull} targets for a set of rows, dropping any whose repo isn't
  // configured locally — shared by createTaskWorkspace and reviewGroup.
  _targetsFor(rows: ReviewRow[]): RepoTarget[] {
    return rows
      .map((row) => ({
        repo: this._repoFor(row.github),
        pull: { github: row.github, number: row.number },
      }))
      .filter((t): t is RepoTarget => !!(t.repo && t.repo.path));
  }

  // the review workspace already tracking this task's branch, if any — a plain
  // synchronous lookup (no priming/network) so the group-header button can color
  // itself "ready" without an N-groups history fetch on every render.
  reviewWorkspaceFor(branch: string | undefined): WorkspaceConfig | null {
    return (
      (this.config.config.workspaces || []).find(
        (w) => w.category === REVIEW_CATEGORY && w.name === branch,
      ) || null
    );
  }

  // "none" (nothing started yet — clicking starts one) | "running" (Claude is
  // actively working) | "done" (a review is available to read). Reflects
  // ClaudePlugin's live reactive state, which is only accurate once the
  // conversation has been primed at least once (setup()'s priming effect does
  // this for every visible task) — after that it stays current via the global
  // SSE "claude" listener (ClaudePlugin.apply), with no polling needed here.
  reviewStateFor(branch: string | undefined): "none" | "running" | "done" {
    const ws = this.reviewWorkspaceFor(branch);
    if (!ws) return "none";
    if (this.claude.running(ws.id)) return "running";
    return this.claude.items(ws.id).length ? "done" : "none";
  }

  reviewTitleFor(branch: string): string {
    const state = this.reviewStateFor(branch);
    if (state === "running") return "Claude is reviewing this task…";
    if (state === "done") {
      const score = this.reviewScoreFor(branch);
      return score === null
        ? "Claude review available — click to read it"
        : `Claude review available — merge-readiness guess: ${score}/100 — click to read it`;
    }
    return "Run a Claude review for this task";
  }

  // Claude's own merge-readiness guess (0-100) for a finished review, or null if
  // none was reported (see ClaudePlugin.reviewScore) — the little colored badge
  // next to the review icon once a review is "done".
  reviewScoreFor(branch: string): number | null {
    const ws = this.reviewWorkspaceFor(branch);
    return ws ? this.claude.reviewScore(ws.id) : null;
  }

  scoreClass(score: number): string {
    return reviewScoreClass(score);
  }

  async createRowWorkspace(row: ReviewRow): Promise<void> {
    const repo = this._repoFor(row.github);
    if (!repo || !repo.path) {
      await this.dialogs.open({
        title: "Create workspace",
        message: `${row.github} isn't a configured repo with a local checkout.`,
        okLabel: "OK",
        cancelLabel: null,
      });
      return;
    }
    return createWorkspaceFromPRs(this._dialogPlugins(), [
      { repo, pull: { github: row.github, number: row.number } },
    ]);
  }

  async createTaskWorkspace(rows: ReviewRow[]): Promise<void> {
    const targets = this._targetsFor(rows);
    if (!targets.length) return;
    return createWorkspaceFromPRs(this._dialogPlugins(), targets);
  }

  // Prime <wsId>'s conversation and start its Claude review ONLY if one hasn't
  // already started ("none" state — never while "running" or "done", so calling
  // this again never re-asks Claude to review again). Shared by _startReview
  // (the group-header icon / task menu's explicit "Review" action, which always
  // wants a review) and addPr's auto-review hook (which only wants one when
  // config.auto_claude_review is on — the caller gates that, not this helper).
  async _runReviewIfNeeded(wsId: string, branch: string | undefined): Promise<void> {
    await this.claude.prime(wsId);
    if (this.reviewStateFor(branch) === "none") {
      const ws = (this.config.config.workspaces || []).find((w) => w.id === wsId);
      if (ws) await runClaudeReview(this._dialogPlugins(), ws);
    }
  }

  // Ensure a review workspace exists for this task (idempotent) and start its
  // Claude review (see _runReviewIfNeeded). Returns the workspace id (or null on
  // failure — an error is already surfaced by resolvePrBranches/createWorktree).
  // Shared by the group-header icon (onReviewIconClick, stays on this screen) and
  // reviewGroup (the task menu's "Review" action, which navigates afterward).
  async _startReview(rows: ReviewRow[]): Promise<string | null> {
    const branch = rows[0]?.branch;
    // fast path: the group's rows already carry their resolved branch name (no
    // fetch needed) — reuse an existing review workspace straight away rather
    // than going through createReviewWorkspace's own (network) pre-check.
    let wsId: string | false | null | undefined = this.reviewWorkspaceFor(branch)?.id;
    if (!wsId) {
      const targets = this._targetsFor(rows);
      if (!targets.length) return null;
      wsId = await createReviewWorkspace(this._dialogPlugins(), targets);
    }
    if (!wsId) return null;
    await this._runReviewIfNeeded(wsId, branch);
    return wsId;
  }

  // the task menu's "Review" action: same as the group-header icon, but always
  // lands on the workspace's own Claude tab afterward — "running" shows the
  // live in-progress conversation, "done" shows the finished answer.
  async reviewGroup(rows: ReviewRow[]): Promise<void> {
    const wsId = await this._startReview(rows);
    if (!wsId) return;
    this.wt.selectOnOpen(wsId);
    this.wt.requestedPane.set("claude");
    this.router.go("workspaces");
  }

  // the group-header icon's click: "none" starts a review right here, without
  // navigating away (this screen is the vantage point — the icon itself starts
  // spinning via reviewStateFor/CSS while it runs); "running" is a no-op, the
  // spinning icon already says what's happening; "done" opens the saved review
  // in a side panel (openReviewPanel) instead of jumping to the Claude tab —
  // that panel's own "Continue to chat with claude" button is the escape hatch
  // for anyone who wants the full transcript.
  async onReviewIconClick(rows: ReviewRow[]): Promise<void> {
    const state = this.reviewStateFor(rows[0]?.branch);
    if (state === "running") return;
    if (state === "done") return this.openReviewPanel(rows[0].branch);
    await this._startReview(rows);
  }

  // open the task's saved review markdown in a floating side panel, straight from
  // disk (ClaudePlugin.fetchReview) — a quick read that doesn't navigate away
  // from this screen the way reviewGroup's "open the Claude tab" does.
  openReviewPanel(branch: string): void {
    const ws = this.reviewWorkspaceFor(branch);
    if (!ws) return;
    this.dialogs.openComponent(ReviewPanel, {
      workspaceId: ws.id,
      label: `Review · ${branch}`,
      onReviewAgain: () => this._rerunReview(branch),
    });
  }

  // start a fresh review turn for a task that already has one saved — unlike
  // _runReviewIfNeeded (which only starts one from the "none" state), this always
  // runs, so it's the only path that can add a second-or-later version to a
  // review's history. Called from the review panel's "Review again" button; a
  // no-op while one is already running. Syncs the workspace's checkouts to their
  // tracked PRs' current heads first (syncReviewWorktree) — otherwise this would
  // just re-review whatever was already checked out, missing any commits pushed
  // since the workspace was created or since the last review.
  async _rerunReview(branch: string): Promise<void> {
    const ws = this.reviewWorkspaceFor(branch);
    if (!ws || this.claude.running(ws.id)) return;
    const rows = this.allRows().filter((r) => r.branch === branch);
    await syncReviewWorktree(this._dialogPlugins(), ws, this._targetsFor(rows));
    await runClaudeReview(this._dialogPlugins(), ws);
  }

  // the tasks with nothing left to follow (every PR merged or closed, forward ports
  // included) — drives the top bar's "Untrack all closed" button, both its visibility
  // and count.
  closedTasks = computed((): ReviewGroup[] =>
    this.groupsView().filter((g) => taskClosed(g.rows, this.code)),
  );

  // untracking a task that still has an open PR means goo stops following it
  // through review/merge — worth a pause. A closed task (merged or not) has
  // nothing left to lose, so it skips the prompt.
  async _confirmUntrack(rows: ReviewRow[]): Promise<boolean> {
    if (taskClosed(rows, this.code)) return true;
    const n = rows.length;
    const res = await this.dialogs.open({
      title: `Untrack unmerged PR${n === 1 ? "" : "s"}?`,
      message:
        "The base PR or one of its forward ports hasn't been merged yet. " +
        "Untracking it now means goo stops following it through review and merge. " +
        UNTRACK_CLEANUP,
      okLabel: "Untrack anyway",
    });
    return !!res;
  }

  async untrackGroup(rows: ReviewRow[]): Promise<void> {
    if (!(await this._confirmUntrack(rows))) return;
    this.reviews.untrackMany(
      this.config,
      rows.map((r) => r.id),
    );
    await this._cleanUpUntracked(rows);
  }

  // bulk-drop every closed task — the top bar's "Untrack all closed" button.
  async untrackAllClosed(): Promise<void> {
    const groups = this.closedTasks();
    if (!groups.length) return;
    const n = groups.length;
    const res = await this.dialogs.open({
      title: `Untrack ${n} closed task${n === 1 ? "" : "s"}?`,
      message:
        "Every PR in these tasks has been merged or closed, forward ports included. " +
        UNTRACK_CLEANUP,
      okLabel: "Untrack",
    });
    if (!res) return;
    this.reviews.untrackMany(
      this.config,
      groups.flatMap((g) => g.rows.map((r) => r.id)),
    );
    for (const g of groups) await this._cleanUpUntracked(g.rows);
  }

  // delete what goo keeps locally for an untracked task, once nothing tracked still
  // shares its branch: its review workspace (createReviewWorkspace) with its
  // database, then its PRs' local branches, which that workspace may have had
  // checked out. A running review workspace is kept (removeSilently), and so is a
  // branch in use or with unpushed commits (deletePrBranch).
  async _cleanUpUntracked(rows: ReviewRow[]): Promise<void> {
    const branch = rows[0]?.branch;
    if (!branch || this.allRows().some((r) => r.branch === branch)) return;
    const ws = this.reviewWorkspaceFor(branch);
    if (ws) await this.wt.removeSilently(ws, { dropDb: true });
    for (const { forwardPort, previous, head, github, number } of rows) {
      const repo = (this.config.config.repos || []).find((r) => r.github === github && r.path);
      if (forwardPort || previous || !head || !repo) continue;
      await this.code.deletePrBranch(head, repo.id, repo.path, { github, number });
    }
  }

  // where a task may name its odoo.com task: its branch, then its PRs' titles / bodies
  taskTexts(rows: ReviewRow[]): (string | undefined)[] {
    const prInfo = this.reviews.prInfo();
    return [
      ...rows.map((r) => r.branch),
      ...rows.map((r) => r.title),
      ...rows.map((r) => prInfo[r.id]?.body),
    ];
  }

  // a task's (group header's) menu: Create workspace always; Open on GitHub /
  // Open on mergebot only for a single-PR task (ambiguous which PR otherwise —
  // the row's own kebab covers that case); Untrack drops every PR in the task.
  openGroupMenu(ev: MouseEvent, rows: ReviewRow[]): void {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the group's kebab
    const actions: MenuAction[] = [
      { label: "Create workspace", onClick: () => this.createTaskWorkspace(rows) },
      { label: "Review", onClick: () => this.reviewGroup(rows) },
    ];
    if (rows.length === 1) {
      const row = rows[0];
      actions.push({ label: "Open on GitHub", href: row.url });
      actions.push({
        label: "Open on mergebot",
        href: this.code.mergebotUrl(row.github, row.number),
      });
    }
    actions.push({
      label: "Untrack",
      danger: true,
      onClick: () => this.untrackGroup(rows),
    });
    appBus.dispatchEvent(
      new CustomEvent<ActionMenuDetail>("action-menu", { detail: { rect, actions } }),
    );
  }

  hasRowMenu(row: ReviewRow): boolean {
    return !row.previous;
  }

  // a row's menu: Create workspace (a forward port's spans every repo's PR of its
  // version), the PR on GitHub / mergebot / runbot, and a forward port's Send r+
  // while it's open and mergebot has no r+ for it yet, and Rebase while GitHub
  // says an open tracked PR conflicts with its base.
  // Untracking is the task's (group header's) menu.
  openRowMenu(ev: MouseEvent, row: ReviewRow): void {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the row's kebab
    const actions: MenuAction[] = [
      {
        label: "Create workspace",
        onClick: () =>
          row.forwardPort ? this.createForwardPortWorkspace(row) : this.createRowWorkspace(row),
      },
      { label: "Open on GitHub", href: row.url },
    ];
    if (row.loaded || row.forwardPort)
      actions.push({
        label: "Open on mergebot",
        href: this.code.mergebotUrl(row.github, row.number),
      });
    if (row.head)
      actions.push({
        label: "Open on runbot",
        href: `https://runbot.odoo.com/runbot/bundle/${encodeURIComponent(row.head)}`,
      });
    if (
      row.forwardPort &&
      row.state === "open" &&
      ["reviewed", "commented", "to_review"].includes(this._statusKey(row))
    )
      actions.push({
        label: "Send r+",
        title: "post '@robodoo r+' on this PR to approve it for merge",
        onClick: () => this.code.postRPlus(row.github, row.number),
      });
    if (row.conflicting && row.state === "open" && !row.forwardPort)
      actions.push({
        label: "Rebase",
        title: "have Claude (Haiku) rebase this PR's branch locally onto its target branch",
        onClick: () => this.rebaseRow(row),
      });
    appBus.dispatchEvent(
      new CustomEvent<ActionMenuDetail>("action-menu", { detail: { rect, actions } }),
    );
  }

  // the row menu's "Rebase": in the task's review workspace (created if needed),
  // have Claude rebase the row's branch onto its target branch, then land on that
  // workspace's Claude tab to follow it
  async rebaseRow(row: ReviewRow): Promise<void> {
    const repo = this._repoFor(row.github);
    if (!repo?.path) {
      await this.dialogs.open({
        title: "Rebase",
        message: `${row.github} isn't a configured repo with a local checkout.`,
        okLabel: "OK",
        cancelLabel: null,
      });
      return;
    }
    const wsId =
      this.reviewWorkspaceFor(row.branch)?.id ||
      (await createReviewWorkspace(
        this._dialogPlugins(),
        this._targetsFor(this.allRows().filter((r) => r.branch === row.branch)),
      ));
    const ws = wsId && (this.config.config.workspaces || []).find((w) => w.id === wsId);
    if (!ws) return;
    if (this.claude.running(ws.id)) {
      await this.dialogs.open({
        title: "Rebase",
        message: "Claude is already busy in this task's workspace — retry once it's done.",
        okLabel: "OK",
        cancelLabel: null,
      });
      return;
    }
    await this.claude.prime(ws.id);
    await runClaudeRebase(this._dialogPlugins(), ws, {
      github: row.github,
      number: row.number,
      head: row.head,
      version: row.version,
      repo: repo.id,
    });
    this.wt.selectOnOpen(ws.id);
    this.wt.requestedPane.set("claude");
    this.router.go("workspaces");
  }

  // a forward port's workspace spans every repo's PR of its task and version
  createForwardPortWorkspace(row: ReviewRow): Promise<void> {
    const rows = this.rows().filter(
      (r) => r.forwardPort && r.branch === row.branch && r.version === row.version,
    );
    const targets = this._targetsFor(rows);
    if (!targets.length) return this.createRowWorkspace(row);
    return createWorkspaceFromPRs(this._dialogPlugins(), targets);
  }
}
