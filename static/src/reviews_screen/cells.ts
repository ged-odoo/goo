// Rich cells for the Reviews list (see reviews.ts) — each receives { row, screen }.
// `row` is a tracked PR or one of its forward ports (see ReviewsScreen.rows) and
// `screen` is the ReviewsScreen instance (row actions live there). The actions
// column is branches_screen/cells.ts's ActionsCell: it only needs
// screen.hasRowMenu / screen.openRowMenu, which are row-shape agnostic.

import { Component, usePlugin, xml, useProps, t } from "@odoo/owl";
import type { Type } from "@odoo/owl";
import { CodePlugin } from "../core/code_plugin.ts";
import type { PrRef } from "../core/code_plugin.ts";
import type { ForwardPortPull, ForwardPortRow } from "../core/observed_models.ts";
import { ReviewsPlugin } from "../core/reviews_plugin.ts";
import type { RequestedPr, ReviewStatus } from "../core/reviews_plugin.ts";
import type { ReviewsScreen } from "./reviews.ts";
import { ICONS, m, mbIsRPlus } from "../core/common.ts";
import { TaskButton } from "../core/task_button.ts";

// one row of the Reviews list: a tracked PR (ReviewsScreen.allRows — the
// config.reviews entry enriched with its fetched PR info + review status), or
// one of its forward ports (ReviewsScreen.taskRows)
export interface ReviewRow {
  id: string; // "github#number"
  github: string;
  number: number;
  branch: string; // the task's: the tracked PR's head branch, or its `id` until loaded
  version: string; // the PR's target branch ("" until known)
  head: string; // the PR's own head branch ("" until known)
  headUrl: string; // that branch on GitHub ("" until known)
  forwardPort: boolean; // a forward port of a tracked PR, not tracked itself
  previous: number; // >0: the row folding that many previous pull requests (no PR)
  title: string;
  url: string;
  state: string; // GitHub's: open | closed | merged ("" until loaded)
  draft: boolean;
  conflicting: boolean; // GitHub says the PR conflicts with its base
  external: boolean; // authored by someone outside the repo's org
  loaded: boolean;
  reviewStatus: ReviewStatus | undefined;
  important: boolean;
}

// the slice of CodePlugin's mergebot store taskClosed reads (forward-port
// cells/pulls may be missing on a partial matrix)
export interface MergebotView {
  mergebot(): Record<string, string>;
  mbForwardPorts(): Record<
    string,
    { cells?: { pulls?: (PrRef & { status?: string })[] }[] }[] | null
  >;
}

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
export function forwardPortPulls(fp: ForwardPortRow, github: string): ForwardPortPull[] {
  return (fp.cells || [])
    .flatMap((c) => c.pulls || [])
    .filter((p) => p.github === github && !matrixClosed(p));
}

// Requested of you: the PR's title (a link, with a draft badge) / its Track button.
export class RequestedPrCell extends Component {
  static components = { TaskButton };
  props = useProps({ pr: t.any() as Type<RequestedPr>, screen: t.any() as Type<ReviewsScreen> });
  contributorIcon = m(ICONS.contributor);
  static template = xml`
    <span class="rev-pr">
      <a class="pr-link" target="_blank" t-att-href="this.props.pr.url" t-out="'#' + this.props.pr.number"/>
      <span class="rev-pr-title" t-out="this.props.pr.title"/>
      <span t-if="this.props.pr.draft" class="pr-state" t-out="'draft'"/>
      <span t-if="this.props.pr.external" class="rev-external" t-att-title="this.props.pr.author + ' is outside the organization'"><t t-out="this.contributorIcon"/></span>
      <TaskButton texts="[this.props.pr.title, this.props.pr.body]"/>
    </span>`;
}

// Requested of you: the same status pill as the tracked list (StatusCell).
export class RequestedStatusCell extends Component {
  props = useProps({ pr: t.any() as Type<RequestedPr>, screen: t.any() as Type<ReviewsScreen> });
  code = usePlugin(CodePlugin);
  reviews = usePlugin(ReviewsPlugin);
  static template = xml`
    <span t-if="this.meta" class="dash-pr-state" t-att-class="this.meta.cls" t-out="this.meta.label"/>
    <span t-else="" class="brg-dash">—</span>`;

  get meta(): { label: string; cls: string } | undefined {
    const pr = this.props.pr;
    const reviewStatus = this.reviews.reviewStatus()[pr.id];
    if (!reviewStatus) return undefined;
    const mbState = this.code.mergebot()[pr.id] || "";
    const mbDetail = this.code.mbDetails()[pr.id] || "";
    return STATUS_META[statusKey({ reviewStatus }, mbState, mbDetail)];
  }
}

export class TrackCell extends Component {
  props = useProps({ pr: t.any() as Type<RequestedPr>, screen: t.any() as Type<ReviewsScreen> });
  static template = xml`
    <span class="brg-act">
      <span t-if="this.props.screen.isTracked(this.props.pr)" class="pr-state open">tracked</span>
      <button t-else="" class="pbtn" t-on-click="() => this.props.screen.trackRequested(this.props.pr)">Track</button>
    </span>`;
}

// PR: "#number" link + title (a dash placeholder while the PR's info hasn't
// loaded yet, a note for a forward port fw-bot hasn't opened yet).
// ID: the row's PR, GitHub-style (odoo/odoo#123), linking to it
export class IdCell extends Component {
  props = useProps({
    row: t.any() as Type<ReviewRow>,
    screen: t.any() as Type<ReviewsScreen>,
  });

  static template = xml`
    <a t-if="!this.props.row.previous" class="pr-link" target="_blank" t-att-href="this.props.row.url"
       t-out="this.props.row.github + '#' + this.props.row.number"/>`;
}

// Title: the PR's title and draft / requested badges, or the toggle showing a
// task's folded previous pull requests
export class TitleCell extends Component {
  // { row, screen } — ReviewsScreen._cell (neither validated at runtime)
  props = useProps({
    row: t.any() as Type<ReviewRow>,
    screen: t.any() as Type<ReviewsScreen>,
  });

  static template = xml`
    <button t-if="this.row.previous" type="button" class="rev-previous"
            t-on-click.stop="() => this.props.screen.showPrevious(this.row.branch)"
            t-out="this.previousLabel"/>
    <span t-else="" class="rev-pr">
      <t t-if="this.row.loaded">
        <span class="rev-pr-title" t-out="this.row.title"/>
        <span t-if="this.row.draft and this.row.state === 'open'" class="pr-state draft">draft</span>
        <span t-if="this.props.screen.isRequested(this.row)" class="pr-state open" title="GitHub lists this PR in your review requests">requested</span>
      </t>
      <span t-else="" class="dim">…</span>
    </span>`;

  get row(): ReviewRow {
    return this.props.row;
  }

  get previousLabel(): string {
    const n = this.row.previous;
    return `Show ${n} previous pull request${n === 1 ? "" : "s"}`;
  }
}

// Branch: the PR's own head branch, linking to it on GitHub, with a button copying it.
export class BranchCell extends Component {
  props = useProps({
    row: t.any() as Type<ReviewRow>,
    screen: t.any() as Type<ReviewsScreen>,
  });

  copyIcon = m(ICONS.copy);
  static template = xml`
    <span t-if="this.props.row.head" class="rev-branch">
      <a class="rev-branch-name" target="_blank" t-att-href="this.props.row.headUrl"
         t-att-title="'open ' + this.props.row.head + ' on GitHub'" t-out="this.props.row.head"/>
      <button type="button" class="rev-copy" title="copy the branch name"
              t-on-click.stop="() => this.copy()"><t t-out="this.copyIcon"/></button>
    </span>
    <span t-elif="!this.props.row.previous" class="brg-dash">—</span>`;

  copy(): void {
    navigator.clipboard?.writeText(this.props.row.head);
  }
}

// Status: the one primary indicator — merged > closed > staged > r+'d > reviewed > commented >
// to-review — folding mergebot's staging state, its r+ acknowledgement (mbIsRPlus, common.ts) and the review-
// status fetch (ReviewsPlugin) into a single pill, in the existing dash-pr-state
// category palette (blocked/progress/ready/merged) so it matches the rest of the app.
export const STATUS_META: Record<StatusKey, { label: string; cls: string }> = {
  merged: { label: "Merged", cls: "merged" },
  closed: { label: "Closed", cls: "other" },
  staged: { label: "Staged", cls: "ready" },
  rplus: { label: "R+'d", cls: "ready" },
  commented: { label: "Commented", cls: "progress" },
  reviewed: { label: "Reviewed", cls: "progress" },
  to_review: { label: "To review", cls: "blocked" },
};

// "merged" outranks everything else, then "closed" (mergebot's word for closed
// unmerged — GitHub's "closed" covers merged PRs too) and "staged" (mergebot has put
// the PR in a staging). mbIsRPlus also returns true for a "merged" or staged mbState, so both
// must be caught here first or they'd be misfiled as "rplus" instead.
export type StatusKey =
  "merged" | "closed" | "staged" | "rplus" | "reviewed" | "commented" | "to_review";

export function statusKey(
  row: { state?: string; reviewStatus?: ReviewStatus },
  mbState: string,
  mbDetail: string,
): StatusKey {
  if (isMerged(row, mbState)) return "merged";
  if (mbState === "closed") return "closed";
  if (mbState === "staged" || mbState === "staging") return "staged";
  if (mbIsRPlus(mbState, mbDetail)) return "rplus";
  if (row.reviewStatus === "reviewed") return "reviewed";
  if (row.reviewStatus === "commented") return "commented";
  return "to_review";
}

// true iff every row in a task is closed unmerged (nothing left to propagate), or
// merged with every forward port it has opened itself merged or closed — the bar for
// "safe to untrack without asking first". A merged row's forward-port branch with no
// PR opened yet fails this (the propagation isn't finished), same as any pull that's
// still open.
export function taskClosed(
  rows: Pick<ReviewRow, "github" | "number" | "state">[],
  code: MergebotView,
): boolean {
  return rows.every((row) => {
    const key = `${row.github}#${row.number}`;
    const mbState = code.mergebot()[key] || "";
    if (!isMerged(row, mbState)) return mbState === "closed";
    return (code.mbForwardPorts()[key] || []).every((fp) => {
      const pulls = (fp.cells || []).flatMap((c) => c.pulls || []);
      if (!pulls.length) return false;
      return pulls.every(
        (p) =>
          matrixMerged(p) ||
          matrixClosed(p) ||
          ["merged", "closed"].includes(code.mergebot()[`${p.github}#${p.number}`]),
      );
    });
  });
}

// Status: the status pill (STATUS_META), then the PR's CI as a "CI" pill colored
// by its checks (ReviewsScreen.rowCi), a click listing them, each linking to its
// build (CiMenu)
export class StatusCell extends Component {
  // { row, screen } — ReviewsScreen._cell (neither validated at runtime)
  props = useProps({
    row: t.any() as Type<ReviewRow>,
    screen: t.any() as Type<ReviewsScreen>,
  });

  code = usePlugin(CodePlugin);
  static template = xml`
    <span t-if="this.row.loaded" class="rev-status">
      <span class="dash-pr-state" t-att-class="this.meta.cls" t-out="this.meta.label"/>
      <t t-set="ci" t-value="this.props.screen.rowCi(this.row)"/>
      <button t-if="ci" class="dash-ci rev-ci" t-att-class="ci.cls" t-att-title="ci.title"
              t-on-click.stop="(ev) => this.props.screen.openCiMenu(ev, ci.checks)"><span class="dash-ci-dot"/>CI</button>
    </span>
    <span t-elif="!this.row.previous" class="brg-dash">—</span>`;

  get row(): ReviewRow {
    return this.props.row;
  }

  get _key(): string {
    return `${this.row.github}#${this.row.number}`;
  }

  get mbState(): string {
    return this.code.mergebot()[this._key] || "";
  }

  get mbDetail(): string {
    return this.code.mbDetails()[this._key] || "";
  }

  get meta(): { label: string; cls: string } {
    return STATUS_META[statusKey(this.row, this.mbState, this.mbDetail)];
  }
}
