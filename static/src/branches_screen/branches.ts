// The merged "Branches & PRs" screen: the shared PR list (core/pr_list.ts) over the
// union of
//   - the local branches (CodePlugin's branch scan), each on the row of its principal
//     PR when it has one (prIndex join), else on a row of its own
//   - the other PRs: a branch's older ones, and authored PRs whose branch has no local
//     checkout anywhere (deleted locally, or opened from another machine)
// The group line hosts the selection for batch delete / close; per-row kebabs keep
// the full branch menu (commits/push/PR/checkout/delete).

import { Component, computed, usePlugin, signal, useEffect, xml } from "@odoo/owl";
import { BASE_BRANCH_RE, baseBranchOf, branchGroup } from "../core/config.ts";
import { CodePlugin } from "../core/code_plugin.ts";
import { ConfigPlugin } from "../core/config_plugin.ts";
import { DialogPlugin } from "../core/dialog_plugin.ts";
import { ServerPlugin } from "../core/server_plugin.ts";

import { WorkspacePlugin, cascadeRemoveDescendants } from "../core/workspace_plugin.ts";
import { SearchBox } from "../core/common.ts";
import { Panel } from "../core/panel.ts";
import { PrList, prRow, PrTasks, RefreshControl, StatusFilter } from "../core/pr_list.ts";
import { CommitsDialog, pushBranchesDialog } from "../core/dialogs.ts";
import type { PullRequest } from "../core/models.ts";
import type { PrRef } from "../core/code_plugin.ts";
import type { DialogField } from "../core/dialog_plugin.ts";
import type { MenuAction } from "../core/menus.ts";
import type { LocalBranch, PrRow, PrTask } from "../core/pr_list.ts";

// how long a PR closed on GitHub is followed on mergebot, for the forward ports still
// in flight after it merged
const RECENTLY_CLOSED_MS = 30 * 24 * 3600 * 1000;

const localBranches = (task: PrTask): LocalBranch[] => task.tracked.flatMap((r) => r.local || []);

export class BranchesScreen extends Component {
  static components = { SearchBox, Panel, PrList, RefreshControl, StatusFilter };
  worktree = usePlugin(WorkspacePlugin); // "wt" badge on branches owned by a worktree
  server = usePlugin(ServerPlugin);
  static template = xml`
    <section>
      <Panel title="'Branches &amp; PRs'">
        <t t-set-slot="title-extra">
          <div class="panel-inline-actions">
            <input type="checkbox" class="br-select" t-att-checked="this.allSelected" t-on-change="() => this.toggleSelectAll()" title="select all branches"/>
            <span class="sub" t-out="this.count"/>
            <button t-if="this.selectedBranches.length" class="pbtn danger" t-on-click="() => this.deleteSelected()">Delete <t t-out="this.selectedBranches.length"/></button>
            <button t-if="this.selectedOpenPrs.length" class="pbtn pr-close-batch" t-on-click="() => this.closeSelected()">Close <t t-out="this.selectedOpenPrs.length"/> PR<t t-if="this.selectedOpenPrs.length !== 1">s</t></button>
          </div>
        </t>
        <t t-set-slot="top-middle">
          <SearchBox value="this.search"/>
          <select t-att-value="this.repoFilter()" t-on-change="ev => this.repoFilter.set(ev.target.value)" title="filter by repository">
            <option value="">All repositories</option>
            <option t-foreach="this.repos" t-as="r" t-key="r" t-att-value="r" t-out="r"/>
          </select>
          <StatusFilter list="this.list"/>
        </t>
        <t t-set-slot="top-right">
          <RefreshControl at="this.code.at()" busy="this.code.loading() or this.list.loads() > 0" refresh="() => this.refresh()"/>
        </t>
      </Panel>
      <div class="content br-fill">
        <div t-att-class="{busy: this.code.busy()}">
          <div t-foreach="this.errors" t-as="e" t-key="e.id" class="dim br-empty" t-out="e.id + ': ' + e.error"/>
          <PrList list="this.list" stateKey="'goo-branches-collapsed'" selection="this.selected"
                  error="this.code.error()" empty="'No branches or pull requests.'">
            <t t-set-slot="group-actions" t-slot-scope="scope">
              <span t-if="this.worktree.isWorktreeBranch(scope.task.key)" class="wt-badge" title="has a worktree">wt</span>
            </t>
          </PrList>
        </div>
      </div>
    </section>`;

  code = usePlugin(CodePlugin);
  config = usePlugin(ConfigPlugin);
  dialogs = usePlugin(DialogPlugin);
  repoFilter = signal(""); // "" = all repositories
  search = signal("");
  selected = signal(new Set<string>()); // branch names ticked for batch actions

  // the rows the search and the repository filter let through
  allRows = computed((): PrRow[] => {
    const { prsIndex, pathByRepo, githubByRepo, pushRemoteByRepo } = this.code.groups();
    const repoFilter = this.repoFilter();
    const q = this.search().trim().toLowerCase();
    const matches = (text: string) => !q || text.toLowerCase().includes(q);
    const title = (pr: PullRequest) => ` ${pr.title} #${pr.number}`;
    const rows: PrRow[] = [];
    // unfiltered, so a filtered-out local branch never resurfaces as a PR without one
    const local = new Set<string>();
    for (const repo of this.code.branchRepos())
      for (const b of repo.branches || []) local.add(`${repo.id}:${b.name}`);
    for (const repo of this.code.branchRepos()) {
      if (repo.error || (repoFilter && repo.id !== repoFilter)) continue;
      const github = githubByRepo[repo.id] || "";
      for (const b of repo.branches) {
        const prs = prsIndex[`${repo.id}:${b.name}`] || [];
        if (!matches(`${b.name} ${repo.id}${prs.map(title).join("")}`)) continue;
        const branch: LocalBranch = {
          repo: repo.id,
          branch: b.name,
          path: pathByRepo[repo.id] || "",
          github,
          push_remote: pushRemoteByRepo[repo.id] || "dev",
          remote: b.remote,
          base: BASE_BRANCH_RE.test(b.name),
          active: b.name === repo.current,
          dirty: b.name === repo.current && repo.dirty,
          repoDirty: repo.dirty,
          pr: prs[0],
        };
        if (prs.length) {
          prs.forEach((pr, i) => rows.push(this._prRow(repo.id, pr, i ? undefined : branch)));
          continue;
        }
        rows.push(
          prRow({ github, number: 0 }, undefined, {
            id: `${repo.id}:${b.name}`,
            branch: branchGroup(b.name),
            version: baseBranchOf(b.name),
            head: b.name,
            headUrl: b.remote && github ? this.code.remoteBranchUrl(repo.id, github, b.name) : "",
            updated: b.date,
            loaded: true,
            local: branch,
          }),
        );
      }
    }
    for (const repo of this.code.prRepos()) {
      if (repo.error || (repoFilter && repo.id !== repoFilter)) continue;
      for (const pr of repo.prs) {
        // (two configured repos may share a GitHub slug, so list the same PR)
        if (local.has(`${repo.id}:${pr.branch}`) || rows.some((r) => r.id === pr.key)) continue;
        if (matches(`${pr.branch} ${repo.id}${title(pr)}`)) rows.push(this._prRow(repo.id, pr));
      }
    }
    return rows;
  });

  _prRow(repo: string, pr: PullRequest, local?: LocalBranch): PrRow {
    const info = { ...pr, head_repo: pr.headRepo, updated_at: pr.updatedAt };
    const row = prRow(pr, info, { local });
    row.version ||= baseBranchOf(pr.branch);
    row.headUrl ||= pr.branch && this.code.remoteBranchUrl(repo, pr.github, pr.branch);
    return row;
  }

  list = new PrTasks({
    tracked: () => this.allRows(),
    menu: (row) => this.rowActions(row),
    sort: "desc",
    status: "unmerged",
  });

  setup(): void {
    this.code.load();
    // mergebot's state and forward-port matrix of the PRs, via CodePlugin
    // (session-deduped)
    useEffect(() => {
      const prs = this._mbPrs();
      if (prs.length) this.list.watch(this.code.loadMergebot(prs));
    });
  }

  // the PRs to ask mergebot about: the open ones, the closed ones listed, and those
  // closed recently — hidden as merged until a forward port in flight is known.
  // External repos aren't on mergebot.
  _mbPrs(): PrRef[] {
    const listed = new Set(this.list.tasks().map((task) => task.key));
    const since = Date.now() - RECENTLY_CLOSED_MS;
    const asked = this.allRows().filter(
      (r) =>
        r.number &&
        !this.code.isExternalRepo(r.github) &&
        (r.state === "open" || listed.has(r.branch) || Date.parse(r.updated) > since),
    );
    return asked.map(({ github, number }) => ({ github, number }));
  }

  // the statuses are re-asked first, for the PRs known so far: the ones the reload
  // brings are then asked by the effect above
  async refresh(): Promise<void> {
    const statuses = this.list.refresh({ mergebot: this._mbPrs() });
    const scope = { branches: new Set<string>(), prs: new Set<string>() };
    await this.list.watch(Promise.all([statuses, this.code.load(true, null, null, scope)]));
  }

  // ── selection (group-level: a Set of branch names) ──
  get allSelected(): boolean {
    const tasks = this.list.tasks();
    const sel = this.selected();
    return tasks.length > 0 && tasks.every((task) => sel.has(task.key));
  }

  toggleSelectAll(): void {
    this.selected.set(
      this.allSelected ? new Set() : new Set(this.list.tasks().map((task) => task.key)),
    );
  }

  // selected branch groups that are still visible (a filter may hide some)
  get selectedTasks(): PrTask[] {
    const sel = this.selected();
    return this.list.tasks().filter((task) => sel.has(task.key));
  }

  // the selected groups' local branches (what batch Delete operates on)
  get selectedBranches(): LocalBranch[] {
    return this.selectedTasks.flatMap(localBranches);
  }

  // the selected groups' open PRs (what batch Close operates on), forward ports that
  // are neither authored nor checked out excluded
  get selectedOpenPrs(): PrRow[] {
    return this.selectedTasks.flatMap((task) =>
      task.tracked.filter((r) => r.state === "open" && r.github),
    );
  }

  // batch-delete every selected branch in each repo where it can be removed
  // (only the checked-out branch is skipped). Open PRs on the selected branches
  // can be closed first via a checkbox.
  async deleteSelected(): Promise<void> {
    const groups = this.selectedTasks.filter((task) => localBranches(task).length);
    if (!groups.length) return;
    const all = this.selectedBranches;
    const rows = all.filter((r) => !this.deleteBlocked(r));
    const skipped = all.length - rows.length;
    const prs = rows.filter(
      (r): r is LocalBranch & { pr: PullRequest } => !!r.pr && r.pr.state === "open" && !!r.github,
    );
    const remoteRows = rows.filter((r) => r.remote && !r.base);
    const what = groups.length === 1 ? `branch "${groups[0].key}"` : `${groups.length} branches`;
    const fields: DialogField[] = [];
    if (remoteRows.length)
      fields.push({
        key: "delRemote",
        type: "checkbox",
        label: `Also delete ${remoteRows.length === 1 ? "it" : "them"} on the push remote`,
        value: false,
      });
    if (prs.length)
      fields.push({
        key: "closePrs",
        type: "checkbox",
        label: `Close ${prs.length === 1 ? "its open pull request" : `${prs.length} open pull requests`}`,
        value: true,
      });
    const res = await this.dialogs.open({
      title: "Delete branches",
      message:
        `Delete ${what} in ${rows.length} repo${rows.length === 1 ? "" : "s"} locally?` +
        (skipped ? ` ${skipped} skipped (checked out).` : "") +
        " This cannot be undone.",
      okLabel: "Delete",
      fields,
    });
    if (!res) return;
    if (res.closePrs) for (const r of prs) await this.code.closePrNoConfirm(r.github, r.pr.number);
    for (const r of rows)
      await this.code.deleteBranchNoConfirm(
        r.branch,
        r.repo,
        r.path,
        !!res.delRemote && r.remote && !r.base,
      );
    this.selected.set(new Set());
  }

  // confirm, then close every selected open PR
  async closeSelected(): Promise<void> {
    const prs = this.selectedOpenPrs;
    if (!prs.length) return;
    const res = await this.dialogs.open({
      title: "Close pull requests",
      message: `Close ${prs.length} pull request${prs.length === 1 ? "" : "s"}? This cannot be undone here (reopen on GitHub).`,
      okLabel: "Close",
      fields: [],
    });
    if (!res) return;
    // independent network ops — fire them concurrently rather than one slow await
    // after another (closePrNoConfirm handles its own errors, so this never rejects)
    await Promise.all(prs.map((pr) => this.code.closePrNoConfirm(pr.github, pr.number)));
    this.selected.set(new Set());
  }

  // single-row delete, confirmed via the dialog. When the branch has an open PR
  // it can be closed first; targets that reference this exact branch can be
  // removed in the same step.
  async deleteRow(r: LocalBranch): Promise<void> {
    if (this.deleteBlocked(r)) return;
    const canRemote = r.remote && !r.base; // pushed, non-base: removable on the remote
    const hasPr = !!(r.pr && r.pr.state === "open" && r.github);
    const targets = (this.config.config.workspaces || []).filter((w) =>
      (w.checkouts || []).some((c) => c.repo === r.repo && c.branch === r.branch),
    );
    const fields: DialogField[] = [];
    if (canRemote)
      fields.push({
        key: "delRemote",
        type: "checkbox",
        label: `Also delete it on the push remote (${r.push_remote})`,
        value: false,
      });
    if (hasPr)
      fields.push({
        key: "closePr",
        type: "checkbox",
        label: `Close PR #${r.pr!.number}`, // hasPr: r.pr is set
        value: true,
      });
    for (const t of targets)
      fields.push({
        key: `tgt:${t.id}`,
        type: "checkbox",
        label: `Delete workspace "${t.name}"`,
        value: false,
      });

    const res = await this.dialogs.open({
      title: `Delete "${r.branch}"?`,
      message: `Force-delete "${r.branch}" in ${r.repo} locally. This cannot be undone.`,
      okLabel: "Delete",
      fields,
    });
    if (!res) return;
    // close the PR before deleting the branch, then drop the branch
    if (hasPr && res.closePr) await this.code.closePrNoConfirm(r.github, r.pr!.number); // hasPr: r.pr is set
    await this.code.deleteBranchNoConfirm(r.branch, r.repo, r.path, !!res.delRemote);
    // remove any workspaces the user opted to delete (canonical write — full
    // records spread so stable ports survive)
    const drop = targets.filter((t) => res[`tgt:${t.id}`]);
    if (drop.length) {
      const ids = new Set(drop.map((t) => t.id));
      for (const t of drop) this.code.eventLog.add(`deleting workspace ${t.name}`);
      // cascade the sub-workspaces while their parents still exist: once a parent is
      // gone, the config's dangling-parent heal demotes its children to root
      const skipped = [];
      for (const t of drop) {
        const res = await cascadeRemoveDescendants(
          {
            config: this.config,
            wt: this.worktree,
            eventLog: this.code.eventLog,
            server: this.server,
          },
          t,
        );
        skipped.push(...res.skipped);
      }
      // a busy workspace the cascade kept stays, even when it was ticked too
      const kept = new Set(skipped.map((w) => w.id));
      this.config.updateConfig({
        workspaces: this.config.config.workspaces.filter((w) => !ids.has(w.id) || kept.has(w.id)),
      });
      if (skipped.length) {
        await this.dialogs.open({
          title: "Some sub-workspaces were kept",
          message: skipped
            .map((w) => `"${w.name}" is still busy — kept, no longer linked to the deleted parent.`)
            .join("\n"),
          okLabel: "OK",
          cancelLabel: null,
        });
      }
    }
  }

  // repositories present in the loaded data (for the filter dropdown)
  get repos(): string[] {
    return [
      ...new Set([
        ...this.code.branchRepos().map((r) => r.id),
        ...this.code.prRepos().map((r) => r.id),
      ]),
    ];
  }

  get count(): string {
    const tasks = this.list.tasks();
    const branches = tasks.flatMap(localBranches).length;
    const prs = tasks.flatMap((task) => task.tracked).filter((r) => r.number).length;
    return `${branches} branch${branches === 1 ? "" : "es"} · ${prs} PR${prs === 1 ? "" : "s"}`;
  }

  // per-repo PR load errors (branch-scan errors surface via code.error())
  get errors(): ReturnType<typeof this.code.prRepos> {
    return this.code.prRepos().filter((r) => r.error);
  }

  openPr(row: LocalBranch): void {
    this.code.eventLog.add(`opening PR for ${row.branch} (${row.repo})`);
    window.open(this.code.prCreateUrl(row.repo, row.github, row.branch), "_blank");
  }

  // a row's own actions: the full branch menu for a local branch, just Close PR for an
  // open PR without one, none for a forward port
  rowActions(row: PrRow): MenuAction[] {
    const r = row.local;
    const closePr: MenuAction[] =
      row.state === "open" && row.github && !row.forwardPort
        ? [
            {
              label: "Close PR",
              danger: true,
              onClick: () => this.code.closePr(row.github, row.number),
            },
          ]
        : [];
    if (!r) return closePr;
    const actions: MenuAction[] = [{ label: "Commits", onClick: () => this.openCommits(r) }];
    if (!r.remote && !r.base)
      actions.push({
        label: "Push",
        title: `push this branch to the ${r.push_remote} remote`,
        onClick: () => this.pushBranch(r),
      });
    if (!r.base && r.remote && r.github && !r.pr)
      actions.push({ label: "Open PR", onClick: () => this.openPr(r) });
    const coBlocked = this.checkoutBlocked(r);
    const delBlocked = this.deleteBlocked(r);
    actions.push(
      ...closePr,
      {
        label: "Checkout",
        disabled: !!coBlocked,
        title: coBlocked || `check out ${r.branch} in ${r.repo}`,
        onClick: () => this.checkout(r),
      },
      {
        label: "Duplicate",
        title: "create a new branch based on this one",
        onClick: () => this.duplicateBranch(r),
      },
      {
        label: "Delete",
        danger: true,
        disabled: !!delBlocked,
        title: delBlocked,
        onClick: () => this.deleteRow(r),
      },
    );
    return actions;
  }

  // why a branch can't be checked out ("" = allowed): already checked out, or the
  // repo's working tree is dirty (a checkout would fail / lose changes)
  checkoutBlocked(row: LocalBranch): string {
    if (row.active) return "this branch is already checked out";
    if (row.repoDirty) return "commit or stash changes first — the working tree is dirty";
    return "";
  }

  checkout(row: LocalBranch): void {
    if (this.checkoutBlocked(row)) return;
    // the backend announces the checkout as a timed SSE event — no pre-log
    this.code.checkout([{ repo: row.repo, path: row.path, branch: row.branch }]);
  }

  pushBranch(row: LocalBranch): Promise<boolean> {
    return pushBranchesDialog(
      this.code,
      this.dialogs,
      [{ path: row.path, branch: row.branch, repo: row.repo }],
      {
        title: `Push "${row.branch}"?`,
        message: `Push ${row.branch} (${row.repo}) to the ${row.push_remote} remote?`,
      },
    );
  }

  // show the last commits on this branch (in a floating dialog)
  openCommits(row: LocalBranch): void {
    if (!row.path) return;
    this.dialogs.openComponent(CommitsDialog, {
      path: row.path,
      ref: row.branch,
      label: `${row.repo} · ${row.branch}`,
      github: row.github || "",
    });
  }

  // create a new branch based on this one (git branch <new> <branch> — no checkout)
  async duplicateBranch(row: LocalBranch): Promise<void> {
    const res = await this.dialogs.open({
      title: `Duplicate "${row.branch}" (${row.repo})`,
      fields: [
        {
          key: "branch",
          type: "text",
          label: "New branch name",
          value: row.branch,
          placeholder: "new branch name",
        },
      ],
    });
    if (!res) return;
    const name = (res.branch || "").trim();
    if (!name) return;
    this.code.createBranch(row.path, name, row.branch);
  }

  // why a branch can't be deleted ("" = deletable). Deleting closes an open PR
  // (it removes the head branch), so require closing the PR first.
  deleteBlocked(row: LocalBranch): string {
    if (row.active) return "cannot delete the checked-out branch";
    return ""; // an open PR no longer blocks: the delete dialog offers to close it
  }
}
