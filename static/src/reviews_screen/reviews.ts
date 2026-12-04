// Reviews: a curated watchlist of other people's PRs to review, r+, and follow
// through to merge (config.reviews). One row per tracked PR, grouped by branch
// name — the cross-repo convention a multi-repo task always shares — so a task
// spanning several repos gets one group with a rollup status and a single
// "create workspace for this task" action that resolves every repo's branch at
// once (createWorkspaceFromPRs, workspaces_screen/dialogs.ts).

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
import { ReviewsPlugin } from "./reviews_plugin.ts";
import { ReviewPanel } from "./review_panel.ts";
import { appBus, ICONS, m } from "../core/common.ts";
import { timeAgo, reviewScoreClass } from "../core/utils.ts";
import { Panel } from "../core/panel.ts";
import { RecordList, recordset } from "../core/recordset.ts";
import {
  createReviewWorkspace,
  createWorkspaceFromPRs,
  runClaudeReview,
  syncReviewWorktree,
  REVIEW_CATEGORY,
} from "../workspaces_screen/dialogs.ts";
import { ActionsCell } from "../branches_screen/cells.ts";
import type { ReviewRow } from "./cells.ts";
import type { RequestedPr } from "./reviews_plugin.ts";
import type { PrRef } from "../core/code_plugin.ts";
import type { RepoConfig, WorkspaceConfig } from "../core/config.ts";
import type { PrTarget } from "../workspaces_screen/dialogs.ts";
import type { ActionMenuDetail, MenuAction } from "../core/menus.ts";
import type { ForwardPortRow } from "../core/observed_models.ts";
import {
  ForwardPortsCell,
  RequestedPrCell,
  RequestedStatusCell,
  TrackCell,
  isMerged,
  PrCell,
  STATUS_META,
  StatusCell,
  type StatusKey,
  statusKey,
  taskFullyMerged,
  worstStatusKey,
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
            <option value="merged">Merged</option>
          </select>
          <label class="rev-chk" title="show the PRs opened from outside the organization">
            <input type="checkbox" t-att-checked="this.showExternal()" t-on-change="() => this.showExternal.set(!this.showExternal())"/>External
          </label>
        </t>
        <t t-set-slot="top-right">
          <span class="meta" t-out="this.stamp"/>
          <button class="pbtn danger" t-att-disabled="!this.mergedTaskCount" t-on-click="() => this.untrackAllMerged()">Untrack all merged (<t t-out="this.mergedTaskCount"/>)</button>
          <button class="pbtn" t-on-click="() => this.refresh()"><t t-out="this.refreshIcon"/>Refresh</button>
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
          <div class="brg-table rev-table">
            <RecordList recordset="this.rs" groupBy="this.groupByBranch"
                        collapsible="true" stateKey="'goo-review-queue-collapsed'">
              <t t-set-slot="group-header" t-slot-scope="scope">
                <span class="rl-group-label" t-out="scope.g.key"/>
                <span t-if="scope.g.rows.length > 1" class="dash-pr-state" t-att-class="this.rollup(scope.g.rows).cls" t-out="this.rollup(scope.g.rows).label"/>
                <span t-if="scope.g.rows.some((r) => r.external)" class="rev-external"
                      title="opened by someone outside the organization"><t t-out="this.contributorIcon"/></span>
                <TaskButton texts="this.taskTexts(scope.g.rows)"/>
                <span class="rl-group-count" t-out="'(' + scope.g.rows.length + ')'"/>
                <button class="rev-important" t-att-class="{on: this.isImportant(scope.g.rows)}"
                        t-att-title="this.isImportant(scope.g.rows) ? 'unflag as important' : 'flag as important'"
                        t-on-click.stop="(ev) => this.toggleImportant(scope.g.rows)"><t t-out="this.warningIcon"/></button>
                <button class="rev-review" t-att-class="this.reviewStateFor(scope.g.key)"
                        t-att-title="this.reviewTitleFor(scope.g.key)"
                        t-on-click.stop="(ev) => this.onReviewIconClick(scope.g.rows)">
                  <t t-out="this.claudeIcon"/>
                  <span t-if="this.reviewScoreFor(scope.g.key) !== null" class="rev-score"
                        t-att-class="this.scoreClass(this.reviewScoreFor(scope.g.key))"
                        t-out="this.reviewScoreFor(scope.g.key)"/>
                </button>
                <button class="dash-kebab" title="task actions" t-on-click.stop="(ev) => this.openGroupMenu(ev, scope.g.rows)"><t t-out="this.kebabIcon"/></button>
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
        // groups alone (by its own id) until its branch is known, so loading
        // rows never transiently pile into one shared group
        branch: info?.branch || t.id,
        title: info?.title || "",
        url: info?.url || `https://github.com/${t.github}/pull/${t.number}`,
        state: info?.state || "",
        draft: info?.draft || false,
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

  rows = (): ReviewRow[] => this.groupsView().flatMap((g) => g.rows);
  groupByBranch = (row: ReviewRow): string => row.branch;

  // every forward-port pull across every merged tracked row — their own
  // mergebot/review status needs its own fetch, since the tracked row's own
  // fetch only covers the row's own PR, not what its forward-port matrix names.
  forwardPortPairs = computed((): PrRef[] => {
    const seen = new Set<string>();
    const pairs: PrRef[] = [];
    for (const row of this.allRows()) {
      const key = `${row.github}#${row.number}`;
      if (!isMerged(row, this.code.mergebot()[key] || "")) continue;
      for (const fp of this.code.mbForwardPorts()[key] || []) {
        for (const pull of (fp.cells || []).flatMap((c) => c.pulls || [])) {
          const k = `${pull.github}#${pull.number}`;
          if (seen.has(k)) continue;
          seen.add(k);
          pairs.push({ github: pull.github, number: pull.number });
        }
      }
    }
    return pairs;
  });

  _cell = (row: ReviewRow): { row: ReviewRow; screen: ReviewsScreen } => ({ row, screen: this });
  rs = recordset(this.rows, [
    { name: "repo", label: "Repo", get: (r) => this._repoLabel(r.github) },
    { name: "pr", label: "PR", component: PrCell, cellProps: this._cell },
    { name: "status", label: "Status", component: StatusCell, cellProps: this._cell },
    { name: "fwports", label: "Forward ports", component: ForwardPortsCell, cellProps: this._cell },
    { name: "act", label: "", component: ActionsCell, cellProps: this._cell },
  ]);

  setup(): void {
    this.loadRequested();
    useEffect(() => {
      const tracked = this.config.config.reviews || [];
      if (!tracked.length) return;
      this.reviews.loadPrInfo(tracked);
      this.reviews.loadReviewStatus(tracked);
      this.code.loadMergebot(tracked);
    });
    // once a tracked PR's forward-port matrix is known, fetch those PRs' own
    // status too (re-runs as the matrix fills in, e.g. a forward-port opens later)
    useEffect(() => {
      const pairs = this.forwardPortPairs();
      if (!pairs.length) return;
      this.code.loadMergebot(pairs);
      this.reviews.loadReviewStatus(pairs);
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

  // worst-of across a group's rows, in STATUS_META's precedence order
  rollup(rows: ReviewRow[]): { label: string; cls: string } {
    return STATUS_META[worstStatusKey(rows.map((r) => this._statusKey(r)))];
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
    const n = this.rows().length;
    return `${n} PR${n === 1 ? "" : "s"}`;
  }

  get stamp(): string {
    if (this.reviews.loading()) return "refreshing…";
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
    const fpPairs = this.forwardPortPairs();
    await Promise.all([
      this.loadRequested(true),
      this.reviews.loadPrInfo(tracked, true),
      this.reviews.loadReviewStatus(tracked, true),
      this.reviews.loadReviewStatus(fpPairs, true),
      this.code.refreshStatuses([], [...tracked, ...fpPairs]),
      this.tasks.reload(),
    ]);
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

  // how many tasks are fully merged (base PR(s) + every forward port) — drives
  // the top bar's "Untrack all merged" button, both its visibility and count.
  get mergedTaskCount(): number {
    return this.groupsView().filter((g) => taskFullyMerged(g.rows, this.code)).length;
  }

  // untracking a task that isn't fully merged yet means goo stops following
  // it through review/merge — worth a pause. A fully-merged task has nothing
  // left to lose, so it skips the prompt.
  async _confirmUntrack(rows: ReviewRow[]): Promise<boolean> {
    if (taskFullyMerged(rows, this.code)) return true;
    const n = rows.length;
    const res = await this.dialogs.open({
      title: `Untrack unmerged PR${n === 1 ? "" : "s"}?`,
      message:
        "The base PR or one of its forward ports hasn't been merged yet. " +
        "Untracking it now means goo stops following it through review and merge.",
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
    await this._removeWorkspaceIfOrphaned(rows[0]?.branch);
  }

  // bulk-drop every task that's fully merged (base PR(s) + every forward port)
  // — the top bar's "Untrack all merged" button.
  async untrackAllMerged(): Promise<void> {
    const groups = this.groupsView().filter((g) => taskFullyMerged(g.rows, this.code));
    if (!groups.length) return;
    const n = groups.length;
    const res = await this.dialogs.open({
      title: `Untrack ${n} fully-merged task${n === 1 ? "" : "s"}?`,
      message: "Every base PR and forward port in these tasks has been merged.",
      okLabel: "Untrack",
    });
    if (!res) return;
    this.reviews.untrackMany(
      this.config,
      groups.flatMap((g) => g.rows.map((r) => r.id)),
    );
    await Promise.all(groups.map((g) => this._removeWorkspaceIfOrphaned(g.rows[0]?.branch)));
  }

  // drop the task's auto-created review workspace (createReviewWorkspace) once
  // nothing tracked still shares its branch — untracking every PR in a task
  // shouldn't leave its worktree/checkout behind forever. Skipped (does
  // nothing) when another row on the same branch is still tracked (a
  // multi-repo task untracked one row at a time via untrackRow) or when the
  // workspace is busy (removeSilently itself no-ops then) — the untrack action
  // was already confirmed, so this stays silent, same as cascade child removal.
  async _removeWorkspaceIfOrphaned(branch: string | undefined): Promise<void> {
    if (!branch) return;
    if (this.allRows().some((r) => r.branch === branch)) return;
    const ws = this.reviewWorkspaceFor(branch);
    if (ws) await this.wt.removeSilently(ws);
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
      actions.push({ label: "Open on GitHub", onClick: () => window.open(row.url, "_blank") });
      actions.push({
        label: "Open on mergebot",
        onClick: () => window.open(this.code.mergebotUrl(row.github, row.number), "_blank"),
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

  hasRowMenu(): boolean {
    return true;
  }

  // a forward-port branch's menu: one Create workspace spanning every repo the
  // branch's PRs are in, plus per-PR Open on GitHub / Open on mergebot / Send
  // r+ (repo-suffixed only when the branch spans more than one repo).
  openForwardPortMenu(ev: MouseEvent, row: ReviewRow, fp: ForwardPortRow): void {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the branch badge
    const pulls = (fp.cells || []).flatMap((c) => c.pulls || []);
    const targets = pulls
      .map((p) => ({ repo: this._repoFor(p.github), pull: { github: p.github, number: p.number } }))
      .filter((t): t is RepoTarget => !!(t.repo && t.repo.path));
    const actions: MenuAction[] = [];
    if (targets.length)
      actions.push({
        label: "Create workspace",
        onClick: () => createWorkspaceFromPRs(this._dialogPlugins(), targets),
      });
    for (const p of pulls) {
      const suffix = pulls.length > 1 ? ` (${this._repoLabel(p.github)})` : "";
      actions.push({
        label: `Open on GitHub${suffix}`,
        onClick: () => window.open(this.code.pullRequestUrl(p.github, p.number), "_blank"),
      });
      actions.push({
        label: `Open on mergebot${suffix}`,
        onClick: () => window.open(this.code.mergebotUrl(p.github, p.number), "_blank"),
      });
      actions.push({
        label: `Send r+${suffix}`,
        onClick: () => this.code.postRPlus(p.github, p.number),
      });
    }
    appBus.dispatchEvent(
      new CustomEvent<ActionMenuDetail>("action-menu", { detail: { rect, actions } }),
    );
  }

  openRowMenu(ev: MouseEvent, row: ReviewRow): void {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the row's kebab
    const actions: MenuAction[] = [
      { label: "Create workspace", onClick: () => this.createRowWorkspace(row) },
      { label: "Open on GitHub", onClick: () => window.open(row.url, "_blank") },
    ];
    if (row.loaded)
      actions.push({
        label: "Open on mergebot",
        onClick: () => window.open(this.code.mergebotUrl(row.github, row.number), "_blank"),
      });
    actions.push({
      label: "Untrack",
      danger: true,
      onClick: () => this.untrackRow(row),
    });
    appBus.dispatchEvent(
      new CustomEvent<ActionMenuDetail>("action-menu", { detail: { rect, actions } }),
    );
  }

  async untrackRow(row: ReviewRow): Promise<void> {
    if (!(await this._confirmUntrack([row]))) return;
    this.reviews.untrack(this.config, row.id);
    await this._removeWorkspaceIfOrphaned(row.branch);
  }
}
