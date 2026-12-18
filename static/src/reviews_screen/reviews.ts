// Reviews: a curated watchlist of other people's PRs to review, r+, and follow
// through to merge (config.reviews). The shared PR list (core/pr_list.ts) over the
// tracked PRs: they're grouped by branch name — the cross-repo convention a
// multi-repo task always shares — so a task spanning several repos gets one group
// with a single "create workspace for this task" action that resolves every repo's
// branch at once (createWorkspaceFromPRs, workspaces_screen/dialogs.ts).

import { Component, computed, usePlugin, signal, useEffect, xml } from "@odoo/owl";
import { CodePlugin } from "../core/code_plugin.ts";
import { ConfigPlugin } from "../core/config_plugin.ts";
import { DatabasePlugin } from "../core/database_plugin.ts";
import { DialogPlugin } from "../core/dialog_plugin.ts";
import { EventLogPlugin } from "../core/event_log_plugin.ts";
import { RouterPlugin } from "../core/router_plugin.ts";
import { WorkspacePlugin } from "../core/workspace_plugin.ts";
import { ClaudePlugin } from "../workspaces_screen/claude_plugin.ts";
import {
  openActionMenu,
  PrList,
  prRow,
  PrTasks,
  RefreshControl,
  StatusFilter,
} from "../core/pr_list.ts";
import { ReviewsPlugin, type BranchRef } from "../core/reviews_plugin.ts";
import { ReviewPanel } from "./review_panel.ts";
import { ICONS, m } from "../core/common.ts";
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
import type { PrRow, PrTask } from "../core/pr_list.ts";
import type { RequestedPr } from "../core/reviews_plugin.ts";
import type { PrRef } from "../core/code_plugin.ts";
import type { RepoConfig, WorkspaceConfig } from "../core/config.ts";
import type { PrTarget } from "../workspaces_screen/dialogs.ts";
import type { MenuAction } from "../core/menus.ts";
import { RequestedPrCell, RequestedStatusCell, TrackCell, taskClosed } from "./cells.ts";

// a workspace target whose PR's repo is configured with a local checkout
type RepoTarget = PrTarget & { repo: RepoConfig };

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

export class ReviewsScreen extends Component {
  static components = { Panel, PrList, RecordList, RefreshControl, StatusFilter };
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
          <StatusFilter list="this.list"/>
          <label class="rev-chk" title="show the PRs opened from outside the organization">
            <input type="checkbox" t-att-checked="this.showExternal()" t-on-change="() => this.showExternal.set(!this.showExternal())"/>External
          </label>
        </t>
        <t t-set-slot="top-right">
          <button t-if="this.closedTasks().length" class="pbtn danger" t-on-click="() => this.untrackAllClosed()">Untrack all closed (<t t-out="this.closedTasks().length"/>)</button>
          <RefreshControl at="this.reviews.at()" busy="this.list.loads() > 0" refresh="() => this.refresh()"/>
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
        <PrList list="this.list" stateKey="'goo-review-queue-collapsed'" error="this.reviews.error()"
                empty="'No PRs tracked yet — paste one above.'">
          <t t-set-slot="group-actions" t-slot-scope="scope">
            <t t-set="branch" t-value="scope.task.key"/>
            <t t-set="rows" t-value="scope.task.tracked"/>
            <button class="rev-important" t-att-class="{on: this.isImportant(rows)}"
                    t-att-title="this.isImportant(rows) ? 'unflag as important' : 'flag as important'"
                    t-on-click.stop="(ev) => this.toggleImportant(rows)"><t t-out="this.warningIcon"/></button>
            <button class="rev-review" t-att-class="this.reviewStateFor(branch)"
                    t-att-title="this.reviewTitleFor(branch)"
                    t-on-click.stop="(ev) => this.onReviewIconClick(rows)">
              <t t-out="this.claudeIcon"/>
              <span t-if="this.reviewScoreFor(branch) !== null" class="rev-score"
                    t-att-class="this.scoreClass(this.reviewScoreFor(branch))"
                    t-out="this.reviewScoreFor(branch)"/>
            </button>
            <button class="dash-kebab" title="task actions" t-on-click.stop="(ev) => this.openGroupMenu(ev, rows)"><t t-out="this.kebabIcon"/></button>
          </t>
        </PrList>
      </div>
    </section>`;

  code = usePlugin(CodePlugin);
  config = usePlugin(ConfigPlugin);
  db = usePlugin(DatabasePlugin);
  dialogs = usePlugin(DialogPlugin);
  eventLog = usePlugin(EventLogPlugin);
  router = usePlugin(RouterPlugin);
  wt = usePlugin(WorkspacePlugin);
  claude = usePlugin(ClaudePlugin);
  reviews = usePlugin(ReviewsPlugin);
  kebabIcon = m(ICONS.kebab);
  warningIcon = m(ICONS.warning);
  claudeIcon = m(ICONS.claude);
  addPrText = signal("");
  addPrNote = signal("");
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
  allRows = computed((): PrRow[] => {
    const prInfo = this.reviews.prInfo();
    const reviewStatus = this.reviews.reviewStatus();
    return (this.config.config.reviews || []).map((t) =>
      prRow(t, prInfo[t.id], { reviewStatus: reviewStatus[t.id], important: !!t.important }),
    );
  });

  // unchecking External hides a task as soon as one of its PRs is external (it
  // carries the icon)
  list = new PrTasks({
    tracked: () => this.allRows(),
    filter: (task) => this.showExternal() || !task.tracked.some((r) => r.external),
    menu: (row) => this.rowActions(row),
    reviewStatus: true,
  });

  // the tracked PRs whose review status is still worth asking: the open ones
  _openTracked(tracked: readonly PrRef[]): PrRef[] {
    const prInfo = this.reviews.prInfo();
    return tracked.filter((t) => prInfo[`${t.github}#${t.number}`]?.state === "open");
  }

  // the cached data shows at once; these loads revalidate it (ReviewsPlugin,
  // CodePlugin.loadMergebot) and only ask what's unknown or not yet re-asked
  setup(): void {
    this.list.watch(this.loadRequested());
    useEffect(() => {
      const tracked = this.config.config.reviews || [];
      if (!tracked.length) return;
      this.list.watch(
        Promise.all([
          this.reviews.loadPrInfo(tracked),
          this.reviews.loadReviewStatus(this._openTracked(tracked)),
          this.code.loadMergebot(tracked),
        ]),
      );
    });
    // seed each visible task's review status from the backend once (ClaudePlugin.prime
    // is itself a one-shot fetch, guarded internally) — after that, live SSE "claude"
    // events keep it current reactively (ClaudePlugin.apply is wired globally, not
    // just while the Workspaces screen is mounted), so the group-header icon reflects
    // "running"/"done" without any polling here.
    useEffect(() => {
      for (const task of this.list.tasks()) {
        const ws = this.reviewWorkspaceFor(task.key);
        if (ws) this.claude.prime(ws.id);
      }
    });
  }

  _repoLabel(github: string): string {
    const repo = (this.config.config.repos || []).find((r) => r.github === github);
    return repo ? repo.id : github;
  }

  // a task (group of rows) is "important" if any of its PRs is flagged
  isImportant(rows: PrRow[]): boolean {
    return rows.some((r) => r.important);
  }

  toggleImportant(rows: PrRow[]): void {
    this.reviews.toggleImportant(
      this.config,
      rows.map((r) => r.id),
    );
  }

  // the tracked PRs the filters (status, External) let through
  get count(): string {
    const n = this.list.tasks().reduce((sum, task) => sum + task.tracked.length, 0);
    return `${n} PR${n === 1 ? "" : "s"}`;
  }

  get requestedCount(): string {
    const n = this.untrackedRequested().length;
    return n ? `${n} new` : "nothing new";
  }

  isTracked(pr: RequestedPr): boolean {
    return (this.config.config.reviews || []).some((r) => r.id === pr.id);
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

  // a task's PRs in the other configured repos opened after it was tracked (e.g. its
  // enterprise half pushed a day later): asked again for every open tracked PR's
  // branch, in the repos no tracked PR of that branch covers yet
  async trackNewSiblings(): Promise<void> {
    const repos = (this.config.config.repos || []).map((r) => r.github).filter(Boolean);
    const info = this.reviews.prInfo();
    const reviews = this.config.config.reviews || [];
    const covered = new Set(
      reviews.flatMap((r) => (info[r.id]?.branch ? [`${r.github}#${info[r.id].branch}`] : [])),
    );
    const asked = new Map<string, BranchRef>();
    for (const r of reviews) {
      const pr = info[r.id];
      if (pr?.state !== "open" || !pr.branch) continue;
      for (const github of repos) {
        const key = `${github}#${pr.branch}`;
        if (!covered.has(key)) asked.set(key, { github, branch: pr.branch });
      }
    }
    const found = await this.reviews.findSiblings([...asked.values()], true);
    for (const pr of found) this.reviews.track(this.config, pr.github, pr.number);
  }

  async refresh(): Promise<void> {
    const tracked = (this.config.config.reviews || []).map(({ github, number }) => ({
      github,
      number,
    }));
    await this.list.watch(
      Promise.all([
        this.loadRequested(true),
        this.list
          .refresh({
            info: tracked,
            mergebot: tracked,
            reviewStatus: this._openTracked(tracked),
          })
          .then(() => this.trackNewSiblings()),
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
  _targetsFor(rows: PrRow[]): RepoTarget[] {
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

  async createRowWorkspace(row: PrRow): Promise<void> {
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

  async createTaskWorkspace(rows: PrRow[]): Promise<void> {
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
  async _startReview(rows: PrRow[]): Promise<string | null> {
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
  async reviewGroup(rows: PrRow[]): Promise<void> {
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
  async onReviewIconClick(rows: PrRow[]): Promise<void> {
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
  closedTasks = computed((): PrTask[] =>
    this.list.tasks().filter((task) => taskClosed(task.tracked, this.code)),
  );

  // untracking a task that still has an open PR means goo stops following it
  // through review/merge — worth a pause. A closed task (merged or not) has
  // nothing left to lose, so it skips the prompt.
  async _confirmUntrack(rows: PrRow[]): Promise<boolean> {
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

  async untrackGroup(rows: PrRow[]): Promise<void> {
    if (!(await this._confirmUntrack(rows))) return;
    this.reviews.untrackMany(
      this.config,
      rows.map((r) => r.id),
    );
    await this._cleanUpUntracked(rows);
  }

  // bulk-drop every closed task — the top bar's "Untrack all closed" button.
  async untrackAllClosed(): Promise<void> {
    const tasks = this.closedTasks();
    if (!tasks.length) return;
    const n = tasks.length;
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
      tasks.flatMap((task) => task.tracked.map((r) => r.id)),
    );
    for (const task of tasks) await this._cleanUpUntracked(task.tracked);
  }

  // delete what goo keeps locally for an untracked task, once nothing tracked still
  // shares its branch: its review workspace (createReviewWorkspace) with its
  // database, then its PRs' local branches, which that workspace may have had
  // checked out. A running review workspace is kept (removeSilently), and so is a
  // branch in use or with unpushed commits (deletePrBranch).
  async _cleanUpUntracked(rows: PrRow[]): Promise<void> {
    const branch = rows[0]?.branch;
    if (!branch || this.allRows().some((r) => r.branch === branch)) return;
    const ws = this.reviewWorkspaceFor(branch);
    if (ws) await this.wt.removeSilently(ws, { dropDb: true });
    for (const { head, github, number } of rows) {
      const repo = (this.config.config.repos || []).find((r) => r.github === github && r.path);
      if (!head || !repo) continue;
      await this.code.deletePrBranch(head, repo.id, repo.path, { github, number });
    }
  }

  // a task's (group header's) menu: Create workspace and Review always; the PR's links
  // only for a single-PR task (ambiguous which PR otherwise — the row's own kebab
  // covers that case); Untrack drops every PR in the task.
  openGroupMenu(ev: MouseEvent, rows: PrRow[]): void {
    openActionMenu(ev, [
      ...(rows.length === 1 ? this.list.links(rows[0]) : []),
      { label: "Create workspace", onClick: () => this.createTaskWorkspace(rows) },
      { label: "Review", onClick: () => this.reviewGroup(rows) },
      { label: "Untrack", danger: true, onClick: () => this.untrackGroup(rows) },
    ]);
  }

  // a row's own actions: Create workspace (a forward port's spans every repo's PR of
  // its version), a forward port's Send r+ while it's open and mergebot has no r+ for
  // it yet, and Rebase while GitHub says an open tracked PR conflicts with its base.
  // Untracking is the task's (group header's) menu.
  rowActions(row: PrRow): MenuAction[] {
    const actions: MenuAction[] = [
      {
        label: "Create workspace",
        onClick: () =>
          row.forwardPort ? this.createForwardPortWorkspace(row) : this.createRowWorkspace(row),
      },
    ];
    if (row.state !== "open") return actions;
    const status = this.list.statusOf(row) || "";
    if (row.forwardPort && ["reviewed", "commented", "to_review"].includes(status))
      actions.push({
        label: "Send r+",
        title: "post '@robodoo r+' on this PR to approve it for merge",
        onClick: () => this.code.postRPlus(row.github, row.number),
      });
    if (row.conflicting && !row.forwardPort)
      actions.push({
        label: "Rebase",
        title: "have Claude (Haiku) rebase this PR's branch locally onto its target branch",
        onClick: () => this.rebaseRow(row),
      });
    return actions;
  }

  // the row menu's "Rebase": in the task's review workspace (created if needed),
  // have Claude rebase the row's branch onto its target branch, then land on that
  // workspace's Claude tab to follow it
  async rebaseRow(row: PrRow): Promise<void> {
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
  createForwardPortWorkspace(row: PrRow): Promise<void> {
    const rows = (this.list.task(row.branch)?.rows || []).filter(
      (r) => r.forwardPort && r.version === row.version,
    );
    const targets = this._targetsFor(rows);
    if (!targets.length) return this.createRowWorkspace(row);
    return createWorkspaceFromPRs(this._dialogPlugins(), targets);
  }
}
