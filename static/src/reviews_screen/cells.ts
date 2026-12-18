// Rich cells of the Reviews screen's "Requested of you" list (see reviews.ts) — each
// receives { pr, screen } — and the rule telling when a tracked task is over. The
// tracked PRs are listed by core/pr_list.ts.

import { Component, usePlugin, xml, useProps, t } from "@odoo/owl";
import type { Type } from "@odoo/owl";
import { CodePlugin } from "../core/code_plugin.ts";
import type { PrRef } from "../core/code_plugin.ts";
import { isMerged, matrixClosed, matrixMerged, STATUS_META, statusKey } from "../core/pr_list.ts";
import type { PrRow } from "../core/pr_list.ts";
import { ReviewsPlugin } from "../core/reviews_plugin.ts";
import type { RequestedPr } from "../core/reviews_plugin.ts";
import type { ReviewsScreen } from "./reviews.ts";
import { ICONS, m } from "../core/common.ts";
import { TaskButton } from "../core/task_button.ts";

// the slice of CodePlugin's mergebot store taskClosed reads (forward-port
// cells/pulls may be missing on a partial matrix)
export interface MergebotView {
  mergebot(): Record<string, string>;
  mbForwardPorts(): Record<
    string,
    { cells?: { pulls?: (PrRef & { status?: string })[] }[] }[] | null
  >;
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

// Requested of you: the same status pill as the tracked list (STATUS_META).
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

// true iff every row in a task is closed unmerged (nothing left to propagate), or
// merged with every forward port it has opened itself merged or closed — the bar for
// "safe to untrack without asking first". A merged row's forward-port branch with no
// PR opened yet fails this (the propagation isn't finished), same as any pull that's
// still open.
export function taskClosed(
  rows: Pick<PrRow, "github" | "number" | "state">[],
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
