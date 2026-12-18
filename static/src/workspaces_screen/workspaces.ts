import {
  Component,
  onMounted,
  onWillUnmount,
  usePlugin,
  signal,
  untrack,
  useEffect,
  xml,
} from "@odoo/owl";
import { CodePlugin } from "../core/code_plugin.ts";
import { ConfigPlugin } from "../core/config_plugin.ts";
import { DatabasePlugin } from "../core/database_plugin.ts";
import { DialogPlugin } from "../core/dialog_plugin.ts";
import { EventLogPlugin } from "../core/event_log_plugin.ts";
import { ServerPlugin } from "../core/server_plugin.ts";
import { StorePlugin } from "../core/store_plugin.ts";
import { WorkspacePlugin } from "../core/workspace_plugin.ts";
import { ARCHIVED_CATEGORY, BASE_BRANCH_RE } from "../core/config.ts";
import type { WorkspaceConfig, WorkspaceLink } from "../core/config.ts";
import { ICONS, LogConsole, SearchBox, appBus, m, mbCategory } from "../core/common.ts";
import type { MbCategory } from "../core/common.ts";
import { TaskButton, stageClass } from "../core/task_button.ts";
import { TaskPane } from "./task_pane.ts";
import { TasksPlugin } from "../core/tasks_plugin.ts";
import type {
  ActionMenuDetail,
  CiMenuDetail,
  MbMenuDetail,
  MbRow,
  MenuAction,
} from "../core/menus.ts";
import { branchKey } from "../core/models.ts";
import type { CiCheck, CiRollup, PullRequest } from "../core/models.ts";
import type { BranchInfo } from "../core/observed_models.ts";
import {
  autologinLink,
  repoBranchList,
  timeAgo,
  nestByParent,
  descendantWorkspaces,
  taskId,
} from "../core/utils.ts";
import {
  adoptCurrentCheckout,
  categoryOptions,
  deleteWorkspaceDialog,
  startCreateWorkspace,
  startNewWorkspace,
} from "./dialogs.ts";
import { configFromRepos } from "./create_dialog.ts";
import { ClaudeChat } from "./claude_chat.ts";
import { CodePane } from "./code_pane.ts";
import { AddonsPane, AssetsPane, TerminalPane, TestsPane } from "./panes.ts";
import { TerminalDialog } from "../core/terminal.ts";
// ─────────────────────────── Workspaces screen ───────────────────────────

// The primary work surface: every workspace (main-located and worktree) in one
// searchable list; the selected one's detail — status, per-location server
// controls, and the Code / Server logs / Claude / Terminal tabs. A main-located
// workspace shares the primary checkout (one loaded at a time — Start loads it,
// i.e. checks out its branches, then starts the main server on :8069); a worktree
// workspace runs concurrently from its own checkout on its own stable port.

const WORKSPACE_ORDER_KEY = "goo-workspace-order";
const WORKSPACE_ORDER_OPTIONS = [
  { value: "config", label: "Configured order", short: "Configured" },
  { value: "name", label: "Name (A–Z)", short: "Name" },
  { value: "created", label: "Creation date (newest)", short: "Created" },
  { value: "recent", label: "Most recent activity", short: "Recent" },
  { value: "mergebot", label: "Mergebot (blocked first)", short: "Mergebot" },
];
const WORKSPACE_ORDERS = new Set(WORKSPACE_ORDER_OPTIONS.map((option) => option.value));

function savedWorkspaceOrder(): string {
  try {
    const value = localStorage.getItem(WORKSPACE_ORDER_KEY) || "config";
    return WORKSPACE_ORDERS.has(value) ? value : "config";
  } catch {
    return "config";
  }
}

// collapsed category groups (a browser-side view preference, like the ordering)
const WORKSPACE_COLLAPSED_KEY = "goo-workspace-collapsed-categories";

function savedCollapsedGroups(): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(WORKSPACE_COLLAPSED_KEY) ?? "null");
    return new Set<string>(Array.isArray(stored) ? stored : []);
  } catch {
    return new Set();
  }
}

// one workspace checkout joined with its local + remote/PR state (wsRows)
interface WsRow {
  repo: string;
  branch: string;
  github: string;
  present: boolean;
  synced: boolean;
  pr: PullRequest | null;
}

// a wsRows row whose branch carries a pull request on a known GitHub repo (prRows)
type PrRow = WsRow & { pr: PullRequest };

// the list's runbot/CI badge (wsCiStatus)
interface CiBadge {
  cls: string;
  label: string;
  title: string;
  running?: boolean;
  checks?: CiCheck[];
}

// a workspace's aggregate mergebot badge (mbStatus)
interface MbStatus {
  cls: MbCategory;
  label: string;
  url: string;
  rows: (MbRow & { cls: MbCategory; url: string })[];
}

// a list pill (listPills, odooPill)
interface ListPill {
  key: string;
  cls: string;
  sym: string;
  label: string;
  title: string;
}

// repo id -> its live git state, as the Start guard reads it (repoMap)
interface RepoMapEntry {
  current: string;
  dirty: boolean;
  branches: Map<string, BranchInfo>;
}

// a category group of the list, its items nested by parent (listGroups)
interface ListGroup {
  id: string;
  name: string;
  items: { ws: WorkspaceConfig; depth: number }[];
}

export class WorkspacesScreen extends Component {
  static components = {
    TaskButton,
    TaskPane,
    LogConsole,
    ClaudeChat,
    CodePane,
    TerminalPane,
    TestsPane,
    AddonsPane,
    AssetsPane,
    SearchBox,
  };

  static template = xml`
    <section>
      <div class="content wt-content">
        <div class="wt-list">
          <div class="wt-list-title">
            <h1>Workspaces</h1>
            <span class="wt-sp"/>
            <button class="wt-new" t-att-disabled="this.refreshingStatuses()" title="refresh the runbot / mergebot status of every workspace but the archived ones" t-on-click="() => this.refreshStatuses()">
              <span t-if="this.refreshingStatuses()" class="wt-refresh-spin"/>
              <t t-else="" t-out="this.refreshIcon"/>
            </button>
            <button class="pbtn primary" title="New workspace — a bundle of branches, a database and a server" t-on-click="() => this.create()">Add</button>
          </div>
          <div class="wt-list-head">
            <SearchBox value="this.query"/>
          <div class="wt-order-wrap">
            <button class="wt-order" t-att-class="{open: this.orderMenuOpen()}" t-att-title="'order workspaces: ' + this.orderLabel" t-on-click.stop="() => this.orderMenuOpen.set(!this.orderMenuOpen())">
              <t t-out="this.sortIcon"/><span class="wt-order-caret">▾</span>
            </button>
            <div t-if="this.orderMenuOpen()" class="dash-menu wt-order-menu" t-on-click.stop="">
              <button t-foreach="this.orderOptions" t-as="option" t-key="option.value" class="dash-menu-item" t-att-class="{selected: option.value === this.order()}" t-on-click="() => this.chooseOrder(option.value)">
                <span class="wt-order-check"><t t-if="option.value === this.order()" t-out="this.checkIcon"/></span><t t-out="option.label"/>
              </button>
            </div>
          </div>
          </div>
          <div class="wt-list-items">
            <div t-if="!this.list.length" class="wt-empty dim">
              <t t-if="this.query()">No workspace matches.</t>
              <div t-else="" class="wt-empty-cta">
                <p>No workspaces yet.</p>
                <button class="pbtn primary" title="turn the branches currently checked out in your repos into a workspace — no form, one click" t-on-click="() => this.adoptCheckout()">Adopt current checkout</button>
                <button class="pbtn" t-on-click="() => this.create()">New workspace…</button>
              </div>
            </div>
            <div t-foreach="this.listGroups" t-as="grp" t-key="grp.id" class="wt-group">
              <button t-if="grp.name" class="wt-group-head" t-att-title="(this.isCollapsed(grp.id) ? 'expand' : 'collapse') + ' ' + grp.name" t-on-click="() => this.toggleGroup(grp.id)">
                <span class="wt-group-caret" t-att-class="{collapsed: this.isCollapsed(grp.id)}"/>
                <span class="wt-group-name" t-out="grp.name"/>
                <span class="wt-sp"/>
                <span class="wt-group-count" t-out="grp.items.length"/>
              </button>
              <t t-if="!grp.name || !this.isCollapsed(grp.id)">
                <div class="wt-group-items" t-att-class="{'with-header': !!grp.name}">
                  <button t-foreach="grp.items" t-as="row" t-key="row.ws.id" class="wt-item"
                          t-att-class="{selected: row.ws.id === this.wt.selectedId()}" t-on-click="() => this.wt.select(row.ws.id)"
                          t-att-style="row.depth ? 'margin-left:' + (10 + row.depth * 16) + 'px' : ''"
                          t-att-title="this.branchOf(row.ws) + ' · ' + (row.ws.db || '') + (this.isDrifted(row.ws) ? ' · checkout drifted' : '')">
                    <span class="wt-item-top">
                      <span t-if="this.hasDot(row.ws)" class="wt-dot" t-att-class="this.listDotClass(row.ws)"/>
                      <span class="wt-item-name" t-out="row.ws.name"/>
                      <span class="wt-sp"/>
                      <span t-if="this.listAge(row.ws)" class="wt-item-age" t-att-title="this.ageTitle(row.ws)" t-out="this.listAge(row.ws)"/>
                    </span>
                    <span class="wt-item-bot">
                      <span t-foreach="this.repoChips(row.ws)" t-as="chip" t-key="chip.repo" class="wt-chip" t-att-class="chip.cls" t-att-title="chip.title" t-out="chip.label"/>
                      <span t-if="this.isDrifted(row.ws)" class="wt-chip drift" title="checkout drifted — the main checkout no longer matches this workspace">drift</span>
                      <span t-if="this.isWt(row.ws)" class="wt-chip wt" title="worktree workspace">wt</span>
                      <span class="wt-sp"/>
                      <span t-foreach="this.listPills(row.ws)" t-as="pill" t-key="pill.key" class="wt-pill" t-att-class="pill.cls" t-att-title="pill.title">
                        <span t-if="pill.sym" class="wt-pill-sym" t-out="pill.sym"/><t t-out="pill.label"/>
                      </span>
                    </span>
                    <t t-set="odoo" t-value="this.odooPill(row.ws)"/>
                    <span t-if="odoo" class="wt-item-odoo"><span class="wt-pill" t-att-class="odoo.cls" t-att-title="odoo.title" t-out="odoo.label"/></span>
                  </button>
                </div>
              </t>
            </div>
          </div>
        </div>
        <div class="wt-detail">
          <t t-if="this.sel">
            <div class="wt-detail-top">
            <div class="wt-detail-name-row">
              <div class="wt-detail-name" t-att-title="this.sel.name + ' — double-click to edit'"
                   t-on-dblclick="() => this.edit(this.sel)" t-out="this.sel.name"/>
              <!-- one primary slot: a main-located workspace that isn't loaded offers
                   Activate (check out its branches first); once loaded — and always
                   for worktrees — the slot is the Start/Stop toggle -->
              <t t-if="this.config.config.launch_mode !== 'external'">
                <button t-if="!this.isWt(this.sel) and !this.isLoaded(this.sel)" class="pbtn primary wt-lifecycle-btn" t-att-disabled="!this.canActivate(this.sel) or this.activating" t-att-title="this.activateTitle(this.sel)" t-on-click="() => this.activate(this.sel)"><span t-if="this.activating" class="ws-refresh-spin"/><t t-out="this.activating ? 'Activating…' : 'Activate'"/></button>
                <t t-else="">
                  <t t-if="!this.isLive(this.sel)">
                    <div class="wt-start-group">
                      <button class="pbtn primary wt-lifecycle-btn wt-start-btn" t-att-disabled="!this.canStart(this.sel) or this.activating" t-att-title="this.startTitle(this.sel)" t-on-click="() => this.start(this.sel)"><span class="play"/><t t-out="this.startLabel"/></button>
                      <button class="pbtn primary wt-start-caret" t-att-disabled="!this.canStart(this.sel) or this.activating" title="start options" t-on-click.stop="(ev) => this.openStartMenu(ev, this.sel)">▾</button>
                    </div>
                  </t>
                  <button t-else="" class="pbtn stop wt-lifecycle-btn" t-on-click="() => this.stop(this.sel)"><span class="ic square"/>Stop</button>
                </t>
              </t>
              <t t-else="">
                <!-- servers are launched by hand outside goo; this is a read-only check,
                     goo never starts/stops this container itself -->
                <t t-set="ext" t-value="this.wt.externalStatus(this.sel)"/>
                <button class="pbtn ghost wt-lifecycle-btn" t-att-disabled="ext and ext.checking" t-att-title="'read-only: is a container named ' + (this.sel.db || '?') + ' running'" t-on-click="() => this.wt.refreshExternalStatus(this.sel)">
                  <t t-if="ext and ext.checking">Checking…</t>
                  <t t-elif="ext and ext.error">Check failed</t>
                  <t t-elif="ext and ext.running">Running</t>
                  <t t-elif="ext">Not running</t>
                  <t t-else="">Check status</t>
                </button>
                <a t-if="ext and ext.running and ext.url" class="pbtn ghost" target="_blank" t-att-href="ext.url" t-out="ext.url"/>
              </t>
              <t t-set="ci" t-value="this.wsCiStatus(this.sel)"/>
              <t t-if="ci">
                <t t-set="rbUrl" t-value="this.runbotUrl(this.sel)"/>
                <a t-if="rbUrl" class="dash-ci" t-att-class="ci.cls" target="_blank" t-att-href="rbUrl" t-att-title="ci.checks ? '' : ('runbot: ' + ci.title)" t-on-mouseenter="(ev) => this.showCiMenu(ev, ci.checks)" t-on-mouseleave="() => this.hideCiMenu()">
                  <span class="dash-ci-dot"/><t t-out="ci.label"/>
                  <span t-if="ci.running" class="dash-ci-run" title="some checks still running"/>
                </a>
                <span t-else="" class="dash-ci" t-att-class="ci.cls" t-att-title="ci.checks ? '' : ('runbot: ' + ci.title)" t-on-mouseenter="(ev) => this.showCiMenu(ev, ci.checks)" t-on-mouseleave="() => this.hideCiMenu()">
                  <span class="dash-ci-dot"/><t t-out="ci.label"/>
                  <span t-if="ci.running" class="dash-ci-run" title="some checks still running"/>
                </span>
              </t>
              <t t-set="mb" t-value="this.mbStatus(this.sel)"/>
              <a t-if="mb" class="dash-ci dash-mb" t-att-class="mb.cls" target="_blank" t-att-href="mb.url" t-on-mouseenter="(ev) => this.showMbMenu(ev, mb.rows)" t-on-mouseleave="() => this.hideMbMenu()">
                <span class="dash-ci-dot"/><t t-out="mb.label"/>
              </a>
              <TaskButton texts="this.taskTexts(this.sel)" ci="true"/>
              <span t-if="this.stateOf(this.sel) !== 'stopped'" class="wt-state" t-att-class="this.dotClass(this.sel)" t-out="this.stateOf(this.sel)"/>
              <button class="pbtn ghost ws-refresh" t-att-disabled="this.code.loading()" t-att-title="this.workspaceRefreshTitle(this.sel)" t-on-click="() => this.refreshWorkspace(this.sel)">
                <span t-if="this.code.loading()" class="ws-refresh-spin"/>Refresh
              </button>
              <span class="wt-sp"/>
              <t t-if="this.hasUrlButtons(this.sel)">
                <t t-foreach="this.workspaceLinks" t-as="link" t-key="link_index">
                  <button class="pbtn ghost" t-att-disabled="!this.linkUrl(this.sel, link.path)" t-att-title="'open ' + link.path + ' on this workspace\'s server'" t-on-click="() => this.openWorkspaceUrl(this.sel, this.linkUrl(this.sel, link.path))"><t t-out="this.externalIcon"/><t t-out="link.label"/></button>
                </t>
              </t>
              <TaskButton texts="this.taskTexts(this.sel)"/>
              <span class="wt-head-meta" t-att-title="this.sel.db || 'no database'"><t t-out="this.databaseIcon"/><b t-out="this.sel.db || '—'"/></span>
              <span t-if="this.config.config.launch_mode === 'local' and this.portOf(this.sel)" class="wt-head-meta wt-head-port">port <b t-out="this.portOf(this.sel)"/></span>
              <div class="dash-kebab-wrap">
                <button class="dash-kebab" t-att-class="{open: this.menuOpen()}" title="more actions" t-on-click.stop="() => this.menuOpen.set(!this.menuOpen())"><t t-out="this.kebabIcon"/></button>
                <div t-if="this.menuOpen()" class="dash-menu" t-on-click.stop="">
                  <button class="dash-menu-item" title="edit name / branches / database / args" t-on-click="() => this.headMenu(() => this.edit(this.sel))">Edit workspace…</button>
                  <button class="dash-menu-item" t-att-disabled="this.archiveBlocked(this.sel)" t-att-title="this.archiveTitle(this.sel)" t-on-click="() => this.headMenu(() => this.toggleArchived(this.sel))" t-out="this.isArchived(this.sel) ? 'Unarchive workspace' : 'Archive workspace'"/>
                  <button class="dash-menu-item danger" t-att-disabled="!this.canDropDb(this.sel)" t-att-title="this.dropDbTitle(this.sel)" t-on-click="() => this.headMenu(() => this.dropDb(this.sel))">Drop database</button>
                  <button class="dash-menu-item danger" t-att-disabled="this.removeBlocked(this.sel)" t-att-title="this.removeTitle(this.sel)" t-on-click="() => this.headMenu(() => this.remove(this.sel))">Remove workspace</button>
                </div>
              </div>
            </div>
            <div class="wt-tabs">
                <button class="wt-tab" t-att-class="{on: this.pane() === 'code'}" t-on-click="() => this.pane.set('code')"><t t-out="this.icons.code"/>Main</button>
                <button t-if="this.config.config.launch_mode !== 'external'" class="wt-tab" t-att-class="{on: this.pane() === 'log'}" t-on-click="() => this.pane.set('log')"><t t-out="this.icons.journal"/>Server logs</button>
                <button t-if="this.config.config.launch_mode !== 'external'" class="wt-tab" t-att-class="{on: this.pane() === 'tests'}" t-on-click="() => this.pane.set('tests')"><t t-out="this.icons.tests"/>Tests</button>
                <button t-if="this.config.config.launch_mode !== 'external'" class="wt-tab" t-att-class="{on: this.pane() === 'addons'}" t-on-click="() => this.pane.set('addons')"><t t-out="this.icons.addons"/>Addons</button>
                <button class="wt-tab" t-att-class="{on: this.pane() === 'assets'}" t-on-click="() => this.pane.set('assets')"><t t-out="this.icons.assets"/>Assets</button>
                <button class="wt-tab" t-att-class="{on: this.pane() === 'claude'}" t-on-click="() => this.pane.set('claude')"><t t-out="this.icons.claude"/>Claude</button>
                <button t-if="this.config.config.launch_mode !== 'external'" class="wt-tab" t-att-class="{on: this.pane() === 'terminal'}" t-on-click="() => this.openTerminalPane(this.sel)"><t t-out="this.icons.terminal"/>Terminal</button>
                <button t-if="this.tasks.enabled and this.taskIdOf(this.sel)" class="wt-tab" t-att-class="{on: this.pane() === 'task'}" t-on-click="() => this.pane.set('task')"><t t-out="this.icons.task"/>Task</button>
                <button class="wt-tab" t-att-class="{on: this.pane() === 'details'}" t-on-click="() => this.pane.set('details')"><t t-out="this.icons.info"/>Details</button>
              </div>
            </div>
            <div class="wt-panes">
              <div class="wt-pane ws-code-pane" t-if="this.pane() === 'code'">
                <div t-if="this.isDrifted(this.sel)" class="ws-drift-strip">
                  <span class="ws-drift-text">checkout drift: <t t-out="this.driftText(this.sel)"/></span>
                  <span class="wt-sp"/>
                  <button class="pbtn" t-att-disabled="!!this.restoreBlocked(this.sel)" t-att-title="this.restoreTitle(this.sel)" t-on-click="() => this.restore(this.sel)">Restore branches</button>
                  <t t-set="adopt" t-value="this.adoptTarget(this.sel)"/>
                  <button t-if="adopt" class="pbtn" t-att-title="'the current checkout matches ' + adopt.name + ' — make it the loaded workspace instead'" t-on-click="() => this.switchToMatch(adopt)" t-out="'Switch to ' + adopt.name"/>
                  <button t-else="" class="pbtn" title="the terminal detour is the new truth — rewrite this workspace's branches to what is actually checked out" t-on-click="() => this.adopt(this.sel)">Adopt current branches</button>
                  <button class="pbtn" title="keep this workspace as is and save the currently checked-out branches as a new workspace" t-on-click="() => this.saveDriftAsWorkspace(this.sel)">Save as new workspace…</button>
                </div>
                <CodePane t-key="this.sel.id" ws="this.sel"/>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'log'">
                <t t-if="this.isWt(this.sel)">
                  <LogConsole t-key="this.sel.id" title="'Server log'" buffer="this.wt.logBuffer(this.sel.id)" bare="true"/>
                </t>
                <t t-elif="this.isLoaded(this.sel)">
                  <LogConsole t-key="this.sel.id" title="'Server log'" buffer="this.server.output" bare="true"/>
                </t>
                <div t-else="" class="ws-pane-hint dim">This workspace isn't loaded — Start it to see its server log.</div>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'tests'">
                <TestsPane t-if="this.canRunHere(this.sel)" t-key="this.sel.id" ws="this.sel"/>
                <div t-else="" class="ws-pane-hint dim" t-out="this.runHint(this.sel, 'This workspace is not loaded — Start it first to run tests against its database and checkout.')"/>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'addons'">
                <AddonsPane t-if="this.canRunHere(this.sel)" t-key="this.sel.id" ws="this.sel"/>
                <div t-else="" class="ws-pane-hint dim" t-out="this.runHint(this.sel, 'This workspace is not loaded — Start it first to browse and install its modules.')"/>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'assets'">
                <AssetsPane t-if="this.sel.db" t-key="this.sel.id" ws="this.sel"/>
                <div t-else="" class="ws-pane-hint dim">This workspace has no database.</div>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'claude'">
                <ClaudeChat t-if="this.canRunHere(this.sel)" t-key="this.sel.id" target="this.sel" inMain="!this.isWt(this.sel)"/>
                <div t-else="" class="ws-pane-hint dim" t-out="this.runHint(this.sel, 'This workspace is not loaded — load it first, or use a worktree workspace to let Claude work in isolation.')"/>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'terminal'">
                <TerminalPane t-if="this.termUrl" t-key="this.sel.id" url="this.termUrl"/>
                <div t-else="" class="ws-pane-hint dim" t-out="this.termHint"/>
              </div>
              <div class="wt-pane" t-elif="this.pane() === 'task'">
                <TaskPane t-if="this.tasks.enabled and this.taskIdOf(this.sel)" t-key="this.taskIdOf(this.sel)" id="this.taskIdOf(this.sel)"/>
                <div t-else="" class="ws-pane-hint dim">No odoo.com task to show: the "show Odoo task stage" setting is off, or nothing in this workspace's branch or PRs names a task.</div>
              </div>
              <div class="wt-pane ws-details-pane" t-elif="this.pane() === 'details'" t-key="this.sel.id">
                <div class="ws-details-grid">
                  <span class="dim">Location</span>
                  <span t-out="this.locationLabel(this.sel)"/>
                  <t t-if="this.sel.worktree?.dir">
                    <span class="dim">Path</span>
                    <span class="ws-details-path" t-out="this.sel.worktree.dir"/>
                  </t>
                  <span class="dim">Checkouts</span>
                  <span t-out="this.checkoutsLabel(this.sel)"/>
                  <span class="dim">Created</span>
                  <span t-out="this.fmtWhen(this.sel.created_at)"/>
                  <span class="dim">Last activity</span>
                  <span t-out="this.fmtWhen(this.sel.last_activity)"/>
                </div>
                <label class="ws-notes-label dim" for="ws-notes">Notes</label>
                <textarea id="ws-notes" class="ws-notes" placeholder="Anything worth remembering about this workspace — context, findings, next steps…"
                          t-att-value="this.sel.notes || ''"
                          t-on-change="ev => this.config.workspace(this.sel.id)?.setNotes(ev.target.value)"/>
              </div>
            </div>
          </t>
          <div t-else="" class="wt-detail-empty dim">Select a workspace on the left, or create one.</div>
          <div t-if="this.activating" class="ws-activating">
            <div class="ws-activating-box">
              <span class="ws-activating-spin"/>
              <span class="ws-activating-title" t-out="this.activatingLabel"/>
              <span class="ws-activating-hint dim">checking out branches — this can take a moment</span>
            </div>
          </div>
        </div>
      </div>
    </section>`;

  wt = usePlugin(WorkspacePlugin);
  config = usePlugin(ConfigPlugin);
  code = usePlugin(CodePlugin);
  tasks = usePlugin(TasksPlugin);
  db = usePlugin(DatabasePlugin);
  dialogs = usePlugin(DialogPlugin);
  eventLog = usePlugin(EventLogPlugin);
  server = usePlugin(ServerPlugin);
  store = usePlugin(StorePlugin);
  externalIcon = m(ICONS.external);
  databaseIcon = m(ICONS.databases);
  kebabIcon = m(ICONS.kebab);
  sortIcon = m(ICONS.sort);
  checkIcon = m(ICONS.check);
  refreshIcon = m(ICONS.refresh);
  refreshingStatuses = signal(false); // the list's status-refresh spinner
  orderOptions = WORKSPACE_ORDER_OPTIONS;
  icons = {
    code: m(ICONS.code),
    journal: m(ICONS.journal),
    tests: m(ICONS.tests),
    addons: m(ICONS.addons),
    assets: m(ICONS.assets),
    claude: m(ICONS.claude),
    terminal: m(ICONS.terminal),
    info: m(ICONS.info),
    task: m(ICONS.check),
  };

  // which detail pane is shown: code | log | tests | addons | assets | claude | terminal
  pane = signal("code");
  query = signal(""); // the list search
  order = signal(savedWorkspaceOrder()); // config | name | created | recent | mergebot
  orderMenuOpen = signal(false);
  menuOpen = signal(false); // the header's Edit/Remove overflow menu
  collapsedGroups = signal(savedCollapsedGroups()); // collapsed category ids

  setup() {
    this.db.load(); // cache-aware; warms the clone-source list for the create dialog
    // every row shows its task's stage, not just the selected workspace's header
    useEffect(() => {
      for (const ws of this.config.config.workspaces || []) {
        const id = this.taskIdOf(ws);
        if (id) this.tasks.want(id);
      }
    });
    // close the header overflow menu on any outside click
    const closeMenu = () => {
      if (this.menuOpen()) this.menuOpen.set(false);
      if (this.orderMenuOpen()) this.orderMenuOpen.set(false);
    };
    onMounted(() => document.addEventListener("click", closeMenu));
    onWillUnmount(() => document.removeEventListener("click", closeMenu));
    // An explicit cross-screen jump wins once; otherwise resume the last selected
    // workspace (remembered by WorkspacePlugin across screens and page reloads),
    // falling back to the first in the user's saved ordering when it is gone —
    // removed, or belonging to another browser profile's config.
    const requested = this.wt.requestedSelection();
    const inList = (id: string) => id && this.list.find((ws) => ws.id === id);
    const first = inList(requested) || inList(this.wt.selectedId()) || this.list[0];
    if (first) this.wt.select(first.id);
    this.wt.requestedSelection.set("");
    // A jump can target Workspaces while this screen is already mounted (setting
    // the same hash does not remount it). Consume that request reactively too so
    // it cannot leak into the next ordinary visit.
    useEffect(() => {
      const id = this.wt.requestedSelection();
      if (!id) return;
      if (this.list.some((ws) => ws.id === id)) this.wt.select(id);
      this.wt.requestedSelection.set("");
    });
    // Load the selected workspace's code state (drives the Start guard, checkout
    // badges and Code pane), keyed by the selection + its repo set. The effect
    // tracks `this.sel` — i.e. the config records — so it re-runs on EVERY config
    // write, including ones that change nothing here: an activity timestamp (each
    // test run touches it) or another tab's edit echoed over SSE (applyBroadcast
    // rebuilds all records). Without the key guard each of those re-runs called
    // loadWorkspace, and once its 10-minute freshness lapsed every config write
    // re-scanned git in every open tab (see the `loadedIds` pattern below).
    // Keep the loader itself untracked: it reads and then rewrites the shared store.
    let loadedWsKey = "";
    useEffect(() => {
      const ws = this.sel;
      if (!ws) return;
      const ids = new Set((ws.checkouts || []).map((c) => c.repo));
      const key = `${ws.id}:${[...ids].sort().join(",")}`;
      if (!ids.size || key === loadedWsKey) return;
      loadedWsKey = key;
      untrack(() => {
        this.code.loadWorkspace(ws.id, ids, false, null, this._headKeys([ws]));
        // a worktree workspace's own branch/dirty state (Commit/WIP/Amend/Discard/
        // Rebase in its Code tab) lives at ITS OWN directory, never the main
        // checkout loadWorkspace above just scanned — fetched + stored separately
        // (composite-keyed WorktreeRepoStatus, CodePlugin.loadWorktreeBranches)
        if (this.wt.isWorktree(ws)) {
          const dir = this.wt.dirPath(ws);
          this.code.loadWorktreeBranches(
            ws.id,
            [...ids].map((repo) => ({ id: repo, path: `${dir}/${repo}` })),
          );
        }
      });
    });
    // consume the event log's one-shot pane request (its [jump] selects the
    // workspace and sets this before navigating here — the plugin holds it so it
    // survives this screen not being mounted at dispatch time)
    useEffect(() => {
      const pane = this.wt.requestedPane();
      if (!pane) return;
      this.pane.set(pane);
      this.wt.requestedPane.set(""); // one re-run with "" then settles
    });
    // badge data for the whole list, in two effects with different loop-safety.
    //
    // (1) PRs + branches for every workspace's repos. code.load() may NOT be
    // tracked by the effect: it rewrites branchRepos/groups (git reads are
    // volatile — every load yields fresh objects), so tracking its internal reads
    // would re-trigger the effect forever. The body therefore only tracks the
    // config read (_listRepoIds), guards on the repo-set key so unrelated config
    // touches don't reload, and untracks the load() call itself.
    let loadedIds = "";
    useEffect(() => {
      const ids = this._listRepoIds();
      const key = [...ids].sort().join(",");
      if (!ids.size || key === loadedIds) return;
      loadedIds = key;
      untrack(() =>
        this.code.load(false, ids, ids, null, this._headKeys(this._polledWorkspaces(false))),
      );
    });
    // (2) runbot (bundle branches without a PR CI rollup) + mergebot (their PRs)
    // — body-tracked so it re-runs as branches/PRs stream in. Safe: both loaders
    // dedup against what's already held/in-flight (CodePlugin's `have` pattern), so
    // once everything is fetched they no-op and the effect settles.
    useEffect(() => {
      const branches = this._runbotBranches();
      if (branches.length) this.code.loadRunbot(branches);
      const prs = this._prs();
      if (prs.length) this.code.loadMergebot(prs);
    });
  }

  // the branches whose PR is looked up by head ref (forward ports, colleagues'
  // PRs) — the given workspaces' checkouts and what their repos have checked out
  // now — rather than every local branch of their repos (one GitHub ask each)
  _headKeys(list: WorkspaceConfig[]): Set<string> {
    const current = Object.fromEntries(this.code.branchRepos().map((r) => [r.id, r.current]));
    const keys = new Set<string>();
    for (const ws of list)
      for (const c of ws.checkouts || []) {
        keys.add(branchKey(c.repo, c.branch));
        if (current[c.repo]) keys.add(branchKey(c.repo, current[c.repo]));
      }
    return keys;
  }

  // every repo referenced by any workspace's checkouts (for the list-wide load)
  _listRepoIds(): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.config.config.workspaces || [])
      for (const c of ws.checkouts || []) ids.add(c.repo);
    return ids;
  }

  // Force-refresh only the selected workspace's repositories and widen the
  // one-shot runbot/mergebot scope to its configured + currently checked-out
  // branches. This is the same targeted refresh formerly owned by CodePane.
  refreshWorkspace(ws: WorkspaceConfig) {
    const ids = new Set((ws.checkouts || []).map((c) => c.repo));
    if (!ids.size) return;
    return this.code.loadWorkspace(
      ws.id,
      ids,
      true,
      this._workspaceStatusScope(ws),
      this._headKeys([ws]),
    );
  }

  _workspaceStatusScope(ws: WorkspaceConfig) {
    const byId = Object.fromEntries(this.code.branchRepos().map((r) => [r.id, r]));
    const groups = this.code.groups();
    const branches = new Set<string>();
    const prs = new Set<string>();
    for (const c of ws.checkouts || []) {
      const github = groups.githubByRepo[c.repo] || "";
      if (this.code.isExternalRepo(github)) continue;
      for (const branch of new Set(
        [c.branch, byId[c.repo]?.current].filter((b): b is string => !!b),
      )) {
        branches.add(branch);
        const pr = groups.prIndex[branchKey(c.repo, branch)];
        if (pr && github) prs.add(`${github}#${pr.number}`);
      }
    }
    return { branches, prs };
  }

  workspaceRefreshTitle(ws: WorkspaceConfig) {
    const ids = new Set((ws.checkouts || []).map((c) => c.repo));
    const at = this.code.workspaceRefreshedAt(ids);
    const last = at ? timeAgo(new Date(at).toISOString()) : "never";
    return `refresh branches + pull requests · last refreshed ${last}`;
  }

  // ── list badges (runbot/CI + mergebot), scoped to a workspace's checkouts ────
  // one row per checkout with its local + remote/PR state
  wsRows(ws: WorkspaceConfig): WsRow[] {
    const repos = this.repoMap;
    const groups = this.code.groups();
    return (ws.checkouts || []).map(({ repo, branch }) => {
      const r = repos[repo];
      const b = r && r.branches.get(branch);
      return {
        repo,
        branch,
        github: groups.githubByRepo[repo] || "",
        // a worktree has its own checkout, even detached from any local branch
        present: !!b || this.isWt(ws),
        synced: !!b && b.synced, // local tip matches the remote ref (has a real bundle)
        pr: groups.prIndex[branchKey(repo, branch)] || null,
      };
    });
  }

  // the workspaces whose runbot / mergebot status is worth scraping: the active
  // ones — archived means dormant (don't poll a graveyard of dead workspaces on
  // every visit). `withSelected` adds the selected one even if it is archived: a
  // workspace you explicitly opened is not dormant, and its detail header needs
  // the state.
  _polledWorkspaces(withSelected: boolean) {
    const selected = withSelected ? this.wt.selectedId() : null;
    return (this.config.config.workspaces || []).filter(
      (ws) => ws.category !== ARCHIVED_CATEGORY || ws.id === selected,
    );
  }

  // branches needing the scraped runbot fallback: present, ours, pushed (or a base
  // branch), and not already covered by a PR's GitHub CI rollup
  _runbotBranches(withSelected = true): string[] {
    const seen = new Set<string>();
    for (const ws of this._polledWorkspaces(withSelected)) {
      for (const row of this.wsRows(ws)) {
        if (!row.present || this.code.isExternalRepo(row.github)) continue;
        if (!BASE_BRANCH_RE.test(row.branch) && !row.synced) continue;
        const ci = row.pr && row.pr.ci;
        if (ci && ci.checks && ci.checks.length) continue;
        seen.add(row.branch);
      }
    }
    return [...seen];
  }

  // the unique {github, number} of every PR across the polled workspaces (for mergebot)
  _prs(withSelected = true): { github: string; number: number }[] {
    const seen = new Set<string>();
    const prs: { github: string; number: number }[] = [];
    for (const ws of this._polledWorkspaces(withSelected)) {
      for (const row of this.prRows(ws)) {
        if (this.code.isExternalRepo(row.github)) continue;
        const key = `${row.github}#${row.pr.number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        prs.push({ github: row.github, number: row.pr.number });
      }
    }
    return prs;
  }

  // the list header's ⟳: force-refresh the runbot/mergebot status of every
  // workspace but the archived ones (even a selected archived one — its detail
  // Refresh is the way to re-scrape it), spinning until both re-scrapes land
  // (badges stay visible, update in place)
  async refreshStatuses() {
    if (this.refreshingStatuses()) return;
    this.refreshingStatuses.set(true);
    try {
      await Promise.all([
        this.code.refreshStatuses(this._runbotBranches(false), this._prs(false)),
        this.tasks.reload(),
      ]);
    } finally {
      this.refreshingStatuses.set(false);
    }
  }

  // a bundle is per branch name (shared across a workspace's repos): prefer the
  // feature (non-base) branch, else the base
  bundleBranch(ws: WorkspaceConfig): string {
    const branches = (ws.checkouts || []).map((c) => c.branch).filter(Boolean);
    return branches.find((b) => !BASE_BRANCH_RE.test(b)) || branches[0] || "";
  }

  // the present row representing the workspace's bundle (bundle-branch row, else the
  // first present one) — drives the single CI badge
  bundleRow(ws: WorkspaceConfig): WsRow | null {
    const present = this.wsRows(ws).filter((r) => r.present);
    const branch = this.bundleBranch(ws);
    return present.find((r) => r.branch === branch) || present[0] || null;
  }

  // every checkout row of the workspace whose branch carries a pull request. A
  // workspace's change can live in one repo only (an enterprise-only PR) or in
  // several, so anything PR-derived reads all of them, never just the bundle row.
  prRows(ws: WorkspaceConfig): PrRow[] {
    return this.wsRows(ws).filter((r): r is PrRow => !!r.pr && !!r.github);
  }

  // the workspace's runbot/CI badge, rolled up over *all* its PRs (worst wins);
  // falls back to the scraped runbot bundle when no PR reports checks.
  wsCiStatus(ws: WorkspaceConfig): CiBadge | null {
    const rows = this.prRows(ws).filter(
      (r): r is PrRow & { pr: { ci: CiRollup } } => !!r.pr.ci && !!(r.pr.ci.checks || []).length,
    );
    if (rows.length) {
      const multi = rows.length > 1;
      const checks: CiCheck[] = [];
      let failed = false;
      let settledOk = true; // every PR either green or merged
      let pending = false;
      for (const row of rows) {
        const ci = row.pr.ci;
        // Once a PR is merged/closed its CI queue is settled — a check still marked
        // "pending" (e.g. runbot's light build, which lingers after merge) is stale,
        // not actually running. robodoo merges by rebasing + closing, so a merged PR
        // reads as "closed" on GitHub; the mergebot scrape is what flags it merged.
        const mbState = this.code.mergebot()[`${row.github}#${row.pr.number}`] || "";
        const merged = row.pr.state === "merged" || mbState === "merged";
        const settled = merged || row.pr.state === "closed";
        if (ci.overall === "failure") failed = true;
        if (ci.overall !== "success" && !merged) settledOk = false;
        if (!settled && (ci.overall === "pending" || ci.checks.some((c) => c.state === "pending")))
          pending = true;
        // with several PRs in play the hover list must say which repo each check is from
        for (const c of ci.checks)
          checks.push(multi ? { ...c, context: `${row.repo}: ${c.context}` } : c);
      }
      let badge: CiBadge;
      if (failed) badge = { cls: "fail", label: "ko", title: "a CI check failed" };
      else if (settledOk) badge = { cls: "pass", label: "ok", title: "all CI checks passing" };
      else if (pending) badge = { cls: "run", label: "running", title: "CI running" };
      else badge = { cls: "unknown", label: "—", title: "no CI status" };
      badge.running = pending && (failed || settledOk);
      badge.checks = checks;
      return badge;
    }
    // fallback: scraped runbot bundle status
    const row = this.bundleRow(ws);
    if (!row) return null;
    const s = this.code.runbot()[row.branch] || null;
    const result = (s && s.result) || "";
    const running = !!(s && s.running);
    let badge: CiBadge;
    if (result === "success") badge = { cls: "pass", label: "ok", title: "passing" };
    else if (result === "failure") badge = { cls: "fail", label: "ko", title: "failing" };
    else if (running) badge = { cls: "run", label: "running", title: "running" };
    else badge = { cls: "unknown", label: "—", title: "unknown" };
    badge.running = running && !!result;
    if (badge.running) badge.title += " — still running";
    return badge;
  }

  // aggregate mergebot status for a workspace: the most-blocking state across its PRs
  // that have a scraped state. The rows drive the per-repository hover breakdown.
  mbStatus(ws: WorkspaceConfig): MbStatus | null {
    const rows: MbStatus["rows"] = [];
    const RANK: Record<MbCategory, number> = {
      blocked: 0,
      progress: 1,
      ready: 2,
      merged: 3,
      other: 4,
    };
    for (const row of this.prRows(ws)) {
      const state = this.code.mergebot()[`${row.github}#${row.pr.number}`] || "";
      if (!state) continue;
      rows.push({
        repo: row.repo,
        state,
        detail: this.code.mbDetails()[`${row.github}#${row.pr.number}`] || "",
        cls: mbCategory(state),
        url: this.code.mergebotUrl(row.github, row.pr.number),
      });
    }
    if (!rows.length) return null;
    const worst = rows.reduce((a, b) => (RANK[a.cls] <= RANK[b.cls] ? a : b));
    return { cls: worst.cls, label: worst.state, url: rows[0].url, rows };
  }

  runbotUrl(ws: WorkspaceConfig): string {
    const branch = this.bundleBranch(ws);
    const scraped = branch && this.code.runbot()[branch]?.url;
    if (scraped) return scraped;
    for (const row of this.prRows(ws)) {
      const url = (row.pr.ci?.checks || []).find((c) => c.context === "ci/runbot")?.url;
      if (url) return url;
    }
    return "";
  }

  showCiMenu(ev: MouseEvent, checks: CiCheck[] | undefined): void {
    if (!checks || !checks.length) return;
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the hovered CI badge
    appBus.dispatchEvent(new CustomEvent<CiMenuDetail>("ci-menu", { detail: { rect, checks } }));
  }

  hideCiMenu(): void {
    appBus.dispatchEvent(new CustomEvent("ci-menu-hide"));
  }

  showMbMenu(ev: MouseEvent, rows: MbRow[] | undefined): void {
    if (!rows || !rows.length) return;
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the hovered mergebot badge
    appBus.dispatchEvent(new CustomEvent<MbMenuDetail>("mb-menu", { detail: { rect, rows } }));
  }

  hideMbMenu(): void {
    appBus.dispatchEvent(new CustomEvent("mb-menu-hide"));
  }

  // ── list card ────────────────────────────────────────────────────────────────
  // the lifecycle dot only shows when it says something: a live server keeps its
  // state colour, a worktree / the loaded workspace gets the solid "active" dot.
  // An idle, unloaded workspace shows nothing rather than a meaningless grey dot.
  hasDot(ws: WorkspaceConfig) {
    return this.isLive(ws) || this.isWt(ws) || this.isLoaded(ws);
  }

  // one chip per checkout: accent when the repo sits on one of our feature
  // branches (what the workspace actually works on), dim on a base branch
  repoChips(ws: WorkspaceConfig) {
    return this.wsRows(ws).map((r) => ({
      repo: r.repo,
      label: r.repo.slice(0, 3),
      cls: BASE_BRANCH_RE.test(r.branch) ? "base" : r.present ? "" : "missing",
      title: `${r.repo}: ${r.branch}${r.present ? "" : " — not checked out"}`,
    }));
  }

  // the trailing CI + mergebot pills; a workspace with neither reads as "no PR"
  listPills(ws: WorkspaceConfig): ListPill[] {
    const pills: ListPill[] = [];
    const ci = this.wsCiStatus(ws);
    if (ci && ci.cls !== "unknown") {
      const failed = (ci.checks || []).filter((c) => c.state === "failure").length;
      pills.push({
        key: "ci",
        cls: ci.cls,
        sym: ci.cls === "pass" ? "✓" : ci.cls === "fail" ? "✗" : "",
        label: failed > 1 ? `CI ${failed}` : "CI",
        title: "runbot: " + ci.title,
      });
    }
    const mb = this.mbStatus(ws);
    if (mb) {
      pills.push({
        key: "mb",
        cls: mb.cls,
        sym: mb.cls === "ready" || mb.cls === "merged" ? "✓" : mb.cls === "blocked" ? "✗" : "",
        label: mb.cls === "merged" ? "merged" : "merge",
        title: "mergebot: " + mb.label,
      });
    }
    if (!pills.length) {
      // nothing to report yet — but a freshly opened PR (no CI, not staged) is not
      // the same as no PR at all, so say which one it is
      const prs = this.prRows(ws);
      pills.push(
        prs.length
          ? {
              key: "pr",
              cls: "none",
              sym: "",
              label: prs.length > 1 ? "PRs" : `#${prs[0].pr.number}`,
              title: prs.map((r) => `${r.github}#${r.pr.number}`).join(", ") + " — no CI yet",
            }
          : {
              key: "none",
              cls: "none",
              sym: "",
              label: "no PR",
              title: "no pull request on this workspace's branch",
            },
      );
    }
    return pills;
  }

  // the small, non-clickable stage of the workspace's odoo.com task, on a line of its own under
  // the repo chips and CI pills (the header's pill is the link)
  odooPill(ws: WorkspaceConfig): ListPill | null {
    const info = this.tasks.tasks()[this.taskIdOf(ws)];
    if (!info) return null;
    const cls = stageClass(info.stage);
    return {
      key: "odoo",
      // a stage with no colour of its own (plain, or cancelled: .wt-pill.merged is green) stays
      // the pill's base grey — not .none, which is bare text
      cls: `${cls === "merged" || cls === "other" ? "" : cls} odoo`.trim(),
      sym: "",
      label: `Odoo: ${info.stage}`,
      title: `Odoo task: ${info.name}\nStage: ${info.stage}`,
    };
  }

  // compact relative age ("16m", "3d") of the last intentional action on the
  // workspace — the same timestamp the "recently used" order sorts on
  listAge(ws: WorkspaceConfig): string {
    const ts = ws.last_activity || ws.created_at;
    if (!ts) return "";
    const rel = timeAgo(ts);
    return rel === "just now" ? "now" : rel.replace(" ago", "");
  }

  ageTitle(ws: WorkspaceConfig): string {
    if (ws.last_activity) return "last used " + this.fmtWhen(ws.last_activity);
    return ws.created_at ? "created " + this.fmtWhen(ws.created_at) : "";
  }

  // ── list / selection ─────────────────────────────────────────────────────────
  setOrder(value: string): void {
    value = WORKSPACE_ORDERS.has(value) ? value : "config";
    this.order.set(value);
    try {
      localStorage.setItem(WORKSPACE_ORDER_KEY, value);
    } catch {
      /* browser storage can be disabled; the in-memory preference still works */
    }
  }

  chooseOrder(value: string): void {
    this.setOrder(value);
    this.orderMenuOpen.set(false);
    const first = this.list[0];
    if (first) this.wt.select(first.id);
  }

  get orderLabel(): string {
    return (
      WORKSPACE_ORDER_OPTIONS.find((option) => option.value === this.order())?.short || "Order"
    );
  }

  // reads the canonical `workspaces` array — it carries `location` and the stable
  // `port` (the legacy `targets` view drops both by design)
  get list(): WorkspaceConfig[] {
    const all = this.config.config.workspaces || []; // every workspace, config order
    const q = this.query().trim().toLowerCase();
    const rows = (
      q
        ? all.filter((ws) =>
            `${ws.name} ${this.branchOf(ws)} ${ws.db || ""}`.toLowerCase().includes(q),
          )
        : all
    ).map((ws, index) => ({ ws, index }));
    const order = this.order();
    if (order === "name") {
      rows.sort(
        (a, b) =>
          a.ws.name.localeCompare(b.ws.name, undefined, { numeric: true, sensitivity: "base" }) ||
          a.index - b.index,
      );
    } else if (order === "created" || order === "recent") {
      const field = order === "created" ? "created_at" : "last_activity";
      rows.sort((a, b) => {
        const aTime = Date.parse(a.ws[field] || a.ws.created_at || "") || 0;
        const bTime = Date.parse(b.ws[field] || b.ws.created_at || "") || 0;
        return bTime - aTime || a.index - b.index;
      });
    } else if (order === "mergebot") {
      const rank: Record<MbCategory, number> = {
        blocked: 0,
        progress: 1,
        ready: 2,
        merged: 3,
        other: 4,
      };
      const statusRank = new Map(
        rows.map(({ ws }) => {
          const cls = this.mbStatus(ws)?.cls;
          return [ws.id, (cls && rank[cls]) ?? 5];
        }),
      );
      // every row's id is in statusRank (built from these same rows just above)
      rows.sort((a, b) => statusRank.get(a.ws.id)! - statusRank.get(b.ws.id)! || a.index - b.index);
    }
    return rows.map(({ ws }) => ws);
  }

  get categoriesEnabled(): boolean {
    return !!this.config.config.workspace_categories_enabled;
  }

  // the list partitioned into category groups (config order, uncategorized last),
  // preserving the chosen sort within each group. With categories disabled, one
  // anonymous group — the template renders a header only for named groups.
  // "archived" is reserved: its group always renders last (after uncategorized),
  // and — unlike the other categories — even when categories are disabled.
  get listGroups(): ListGroup[] {
    const list = this.list;
    const archived = list.filter((ws) => ws.category === ARCHIVED_CATEGORY);
    const active = list.filter((ws) => ws.category !== ARCHIVED_CATEGORY);
    let groups: { id: string; name: string; items: WorkspaceConfig[] }[];
    if (!this.categoriesEnabled) {
      groups = [{ id: "", name: "", items: active }];
    } else {
      const cats = (this.config.config.workspace_categories || [])
        .map((c) => c.id)
        .filter((c) => c !== ARCHIVED_CATEGORY); // reserved — never in config order
      const byCat = new Map(cats.map((c): [string, WorkspaceConfig[]] => [c, []]));
      const rest: WorkspaceConfig[] = []; // no category, or one that was removed from the list
      for (const ws of active) {
        const bucket = byCat.get(ws.category);
        if (bucket) bucket.push(ws);
        else rest.push(ws);
      }
      groups = cats.map((c) => ({ id: c, name: c, items: byCat.get(c) ?? [] }));
      if (rest.length) groups.push({ id: "\0none", name: "uncategorized", items: rest });
    }
    if (archived.length)
      groups.push({ id: ARCHIVED_CATEGORY, name: ARCHIVED_CATEGORY, items: archived });
    // nest each group's items so a child sits directly below its parent, indented —
    // an item whose parent isn't in this same group renders flat (depth 0), never dropped
    return groups
      .filter((g) => g.items.length)
      .map((g) => ({ ...g, items: nestByParent(g.items) }));
  }

  isArchived(ws: WorkspaceConfig): boolean {
    return ws.category === ARCHIVED_CATEGORY;
  }

  // shelve / restore: archived workspaces keep everything (branches, db, server
  // config) — they just live in the always-last "archived" group and are skipped
  // by the list's runbot/mergebot polling. Unarchive returns to uncategorized.
  // Either way the whole sub-workspace subtree comes along (Workspace.setCategory).
  toggleArchived(ws: WorkspaceConfig) {
    if (this.archiveBlocked(ws)) return;
    this.config.workspace(ws.id)?.setCategory(this.isArchived(ws) ? "" : ARCHIVED_CATEGORY);
  }

  // the loaded workspace is the active one — shelving what currently occupies the
  // main checkout would hide it away. Unarchiving stays allowed either way, so one
  // archived elsewhere (or before it was activated) can always be brought back.
  archiveBlocked(ws: WorkspaceConfig): boolean {
    return !this.isArchived(ws) && this.isLoaded(ws);
  }

  // how many sub-workspaces this archive/unarchive carries along — unarchiving only
  // lifts the ones actually shelved with it (Workspace.setCategory)
  archiveCascadeCount(ws: WorkspaceConfig): number {
    const subs = descendantWorkspaces(this.config.config.workspaces || [], ws.id);
    return this.isArchived(ws)
      ? subs.filter((w) => w.category === ARCHIVED_CATEGORY).length
      : subs.length;
  }

  // the kebab tooltip, naming the cascade so it isn't a surprise
  archiveTitle(ws: WorkspaceConfig): string {
    if (this.archiveBlocked(ws)) return "the active workspace cannot be archived";
    const n = this.archiveCascadeCount(ws);
    const also = n ? `, with its ${n} sub-workspace${n === 1 ? "" : "s"}` : "";
    return this.isArchived(ws)
      ? `move it back to uncategorized${also}`
      : `move it to the archived group${also} (keeps branches, db and settings)`;
  }

  isCollapsed(id: string): boolean {
    return this.collapsedGroups().has(id);
  }

  toggleGroup(id: string): void {
    const next = new Set(this.collapsedGroups());
    if (!next.delete(id)) next.add(id);
    this.collapsedGroups.set(next);
    try {
      localStorage.setItem(WORKSPACE_COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      /* browser storage can be disabled; the in-memory preference still works */
    }
  }

  get sel(): WorkspaceConfig | null {
    return (this.config.config.workspaces || []).find((w) => w.id === this.wt.selectedId()) || null;
  }

  isWt(ws: WorkspaceConfig): boolean {
    return ws.location === "worktree";
  }

  // An activation rewrites the shared checkout, so the whole detail view is stale
  // while it runs — it blocks regardless of which workspace is selected, which also
  // stops a second activation being started underneath the first.
  get activating(): boolean {
    return !!this.server.activatingId();
  }

  get activatingLabel(): string {
    const id = this.server.activatingId();
    const ws = (this.config.config.workspaces || []).find((w) => w.id === id);
    return ws ? `Activating ${ws.name}…` : "Activating…";
  }

  branchOf(ws: WorkspaceConfig): string {
    return (ws.checkouts && ws.checkouts[0] && ws.checkouts[0].branch) || "";
  }

  checkoutsLabel(ws: WorkspaceConfig): string {
    return repoBranchList.format(ws.checkouts || []);
  }

  // Details tab timestamps: absolute local date-time + relative ("2 days ago")
  fmtWhen(ts: string): string {
    const t = Date.parse(ts || "");
    if (!t) return "—";
    const abs = new Date(t).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    return `${abs} · ${timeAgo(ts)}`;
  }

  // ── per-location server state ────────────────────────────────────────────────
  // the workspace occupying the main checkout: the running main server's, else the
  // last activated one (a browser-side fact — see targets_screen isActive)
  get activeId(): string | null | undefined {
    return this.server.loadedWorkspaceId();
  }

  isLoaded(ws: WorkspaceConfig): boolean {
    return !this.isWt(ws) && ws.id === this.activeId;
  }

  // ── checkout drift (intent vs reality, loaded main-located workspaces only) ──
  // the loaded workspace claims the main checkout; a manual `git checkout` in a
  // terminal silently breaks that claim. driftOf lists the mismatched checkouts.
  driftOf(ws: WorkspaceConfig) {
    return this.isLoaded(ws) ? this.store.drift(ws) : [];
  }

  isDrifted(ws: WorkspaceConfig): boolean {
    return this.driftOf(ws).length > 0;
  }

  driftText(ws: WorkspaceConfig): string {
    return this.driftOf(ws)
      .map((c) => `${c.repo} is on ${c.current || "?"}, expected ${c.branch}`)
      .join(" · ");
  }

  // whether runs (tests/addons) and Claude can act on this workspace here: a
  // worktree always (its own checkout), a main-located one only when loaded AND
  // not drifted — running against code that isn't the workspace's would mislead
  canRunHere(ws: WorkspaceConfig): boolean {
    return this.isWt(ws) || (this.isLoaded(ws) && !this.isDrifted(ws));
  }

  // the hint shown in a gated pane (tests / addons / claude) when it can't run here
  runHint(ws: WorkspaceConfig, hint: string): string {
    if (this.isDrifted(ws))
      return "The main checkout no longer matches this workspace — Restore its branches first (see the drift banner on the Code tab).";
    return hint;
  }

  // serverFor: the main slot when it runs this workspace, else its own entry
  stateOf(ws: WorkspaceConfig): string {
    return this.store.serverFor(ws)?.state || "stopped";
  }

  portOf(ws: WorkspaceConfig): number | null {
    if (this.isWt(ws)) return this.wt.port(ws) || ws.port || null;
    return this.stateOf(ws) !== "stopped" ? 8069 : null;
  }

  // the Details tab's Location field — "+ port" only when goo would actually
  // manage one: "local" is the only mode goo allocates a TCP port in (same
  // guard as the wt-head-port badge above); "docker" routes by container name,
  // "external" owns its own port goo has no say in.
  locationLabel(ws: WorkspaceConfig): string {
    if (ws.location !== "worktree") return "Main checkout";
    const port = this.config.config.launch_mode === "local" ? this.portOf(ws) : null;
    return port ? `Own worktree · port ${port}` : "Own worktree";
  }

  dotClass(ws: WorkspaceConfig): string {
    return "wt-dot-" + this.stateOf(ws);
  }

  // the list-row dot: a starting/running server keeps its live colour; a
  // worktree workspace or the loaded (active) one gets a solid black dot, and any
  // other (stopped, inactive) workspace stays faint. Checkout drift no longer
  // recolours the dot — it surfaces as a "drift" badge next to the name instead.
  listDotClass(ws: WorkspaceConfig): string {
    if (this.isLive(ws)) return this.dotClass(ws);
    if (this.isWt(ws) || this.isLoaded(ws)) return "wt-dot-active";
    return this.dotClass(ws);
  }

  isLive(ws: WorkspaceConfig): boolean {
    const s = this.stateOf(ws);
    return s === "running" || s === "starting";
  }

  get isRunning(): boolean {
    return !!this.sel && this.stateOf(this.sel) === "running";
  }

  get startLabel(): string {
    return this.sel && this.stateOf(this.sel) === "starting" ? "Starting…" : "Start";
  }

  // repo id -> { current, dirty, branches } from the live git state (Start guard)
  get repoMap(): Record<string, RepoMapEntry> {
    const map: Record<string, RepoMapEntry> = {};
    for (const repo of this.code.branchRepos()) {
      map[repo.id] = {
        current: repo.current,
        dirty: repo.dirty,
        branches: new Map((repo.branches || []).map((b) => [b.name, b])),
      };
    }
    return map;
  }

  // why Start is blocked for a main-located workspace ("" = it can start). The
  // loaded workspace can always (re)start; switching to another one requires all
  // its branches locally + clean working trees (activate() silently no-ops else).
  _startBlocked(ws: WorkspaceConfig): string {
    if (this.isLive(ws)) return "already running";
    if (this.isDrifted(ws))
      return "the main checkout drifted away from this workspace — Restore its branches first";
    if (this.isWt(ws) || this.isLoaded(ws)) return "";
    const repos = this.repoMap;
    const cos = ws.checkouts || [];
    if (!cos.every(({ repo, branch }) => repos[repo]?.branches.has(branch)))
      return "some of this workspace's branches are missing locally";
    if (cos.some(({ repo }) => repos[repo]?.dirty))
      return "commit or stash changes first — the working tree is dirty";
    return "";
  }

  canStart(ws: WorkspaceConfig): boolean {
    return !this._startBlocked(ws);
  }

  startTitle(ws: WorkspaceConfig): string {
    const blocked = this._startBlocked(ws);
    if (blocked) return blocked;
    if (this.isWt(ws)) return "start this workspace's server on its own port";
    return this.isLoaded(ws)
      ? "start the main server"
      : "load this workspace (check out its branches) and start the main server";
  }

  // ── activation (load without starting) ───────────────────────────────────────
  // main-located only: check out this workspace's branches + make it the loaded
  // workspace, without starting the main server. Blocked for the same reasons a
  // cold Start is (missing/dirty branches), and a no-op once it's the loaded one.
  _activateBlocked(ws: WorkspaceConfig): string {
    if (this.isWt(ws)) return "worktree workspaces don't share the main checkout";
    if (this.isLoaded(ws)) return "already the loaded workspace";
    const repos = this.repoMap;
    const cos = ws.checkouts || [];
    if (!cos.every(({ repo, branch }) => repos[repo]?.branches.has(branch)))
      return "some of this workspace's branches are missing locally";
    if (cos.some(({ repo }) => repos[repo]?.dirty))
      return "commit or stash changes first — the working tree is dirty";
    return "";
  }

  canActivate(ws: WorkspaceConfig): boolean {
    return !this._activateBlocked(ws);
  }

  activateTitle(ws: WorkspaceConfig): string {
    return (
      this._activateBlocked(ws) ||
      "check out this workspace's branches and make it the loaded workspace (without starting the server)"
    );
  }

  async activate(ws: WorkspaceConfig) {
    if (!this.canActivate(ws)) return;
    await this.config.workspace(ws.id)?.activate();
  }

  // ── drift reconciliation (the strip's Restore / Adopt buttons) ────────────────
  // Restore: the workspace is right, the terminal detour was temporary — re-check
  // out its branches (stopping the server if it runs). Same guards as activate.
  restoreBlocked(ws: WorkspaceConfig): string {
    const repos = this.repoMap;
    const cos = ws.checkouts || [];
    if (!cos.every(({ repo, branch }) => repos[repo]?.branches.has(branch)))
      return "some of this workspace's branches are missing locally";
    if (cos.some(({ repo }) => repos[repo]?.dirty))
      return "commit or stash changes first — a working tree is dirty";
    return "";
  }

  restoreTitle(ws: WorkspaceConfig): string {
    return (
      this.restoreBlocked(ws) ||
      (this.isLive(ws)
        ? "stop the server and check out this workspace's branches again"
        : "check out this workspace's branches again")
    );
  }

  async restore(ws: WorkspaceConfig) {
    if (this.restoreBlocked(ws)) return;
    await this.config.workspace(ws.id)?.activate({ restore: true });
  }

  // Adopt: what's checked out is the new truth. If it exactly matches another
  // main-located workspace, switching to that one is the honest move; otherwise
  // rewrite this workspace's checkouts to the actual branches.
  adoptTarget(ws: WorkspaceConfig): WorkspaceConfig | null {
    const repos = this.repoMap;
    return (
      (this.config.config.workspaces || []).find(
        (w) =>
          w.id !== ws.id &&
          w.location !== "worktree" &&
          (w.checkouts || []).length > 0 &&
          (w.checkouts || []).every(({ repo, branch }) => repos[repo]?.current === branch),
      ) || null
    );
  }

  switchToMatch(other: WorkspaceConfig) {
    return this.config.workspace(other.id)?.activate();
  }

  adopt(ws: WorkspaceConfig): void {
    const repos = this.repoMap;
    this.config.workspace(ws.id)?.applyEdit({
      name: ws.name,
      db: ws.db || "",
      on_create_args: ws.on_create_args || "",
      checkouts: (ws.checkouts || []).map(({ repo, branch }) => ({
        repo,
        branch: repos[repo]?.current || branch,
      })),
    });
  }

  // Save-as: keep this workspace untouched and open the create dialog prefilled
  // with the ACTUAL checked-out branches — the terminal detour becomes its own
  // workspace. Named after the drifted feature branch; "create branches" defaults
  // off (the branches exist — they're checked out). Activating it (the dialog's
  // default) also resolves the drift: the new workspace matches reality.
  saveDriftAsWorkspace(ws: WorkspaceConfig) {
    const repos = this.repoMap;
    const checkouts = (ws.checkouts || []).map(({ repo, branch }) => ({
      repo,
      branch: repos[repo]?.current || branch,
    }));
    const feature =
      checkouts.map((c) => c.branch).find((b) => !BASE_BRANCH_RE.test(b)) ||
      checkouts[0]?.branch ||
      "";
    return startCreateWorkspace(this._dialogPlugins(), {
      name: feature,
      config: repoBranchList.format(checkouts),
      db: feature,
      template: "",
      createBranches: false,
    });
  }

  // ── actions ──────────────────────────────────────────────────────────────────
  async start(ws: WorkspaceConfig) {
    if (!this.canStart(ws)) return;
    if (this.isWt(ws)) return this.wt.startServer(ws);
    // loading = today's activate flow: checks out the branches, records the
    // workspace as active, stopping the previous server if needed (no-op when
    // this workspace is already the loaded one)
    await this.config.workspace(ws.id)?.activate();
    await this.server.start(ws.id);
  }

  stop(ws: WorkspaceConfig) {
    return this.isWt(ws) ? this.wt.stopServer(ws) : this.server.stop();
  }

  // the small caret next to Start: alternatives to a plain start — drop the
  // database first (a fresh install, matching whatever Start args/on_create_args
  // are configured), or open an odoo-bin shell REPL against this workspace
  // without starting the server at all
  openStartMenu(ev: MouseEvent, ws: WorkspaceConfig) {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect(); // the Start caret
    const actions: MenuAction[] = [
      { label: "Open shell", onClick: () => this.openShell(ws) },
      {
        label: "Drop database & start",
        danger: true,
        disabled: !this.dbExists(ws),
        title: this.dbExists(ws)
          ? `drop "${ws.db}" then start fresh`
          : `no database "${ws.db}" to drop`,
        onClick: () => this.startWithDrop(ws),
      },
    ];
    appBus.dispatchEvent(
      new CustomEvent<ActionMenuDetail>("action-menu", { detail: { rect, actions } }),
    );
  }

  // an interactive odoo-bin shell REPL popup for this workspace's db/addons —
  // independent of whether its server is running (its own process/container,
  // same TerminalDialog + /api/shell as the Code tab's per-repo terminal)
  openShell(ws: WorkspaceConfig): void {
    this.config.workspace(ws.id)?.touchActivity();
    this.dialogs.openComponent(TerminalDialog, { workspace: ws.id, label: `${ws.name} shell` });
  }

  // Start, but drop the database first — a fresh install from this workspace's
  // Start args, matching what a normal Start would do against a never-initialized
  // db (see _odoo_bin_invocation's on_create_args / is_new handling)
  async startWithDrop(ws: WorkspaceConfig) {
    if (!this.canStart(ws) || !this.dbExists(ws)) return;
    const res = await this.dialogs.open({
      title: `Drop "${ws.db}" and start?`,
      message:
        "This permanently deletes the database, then starts a fresh install. This cannot be undone.",
      okLabel: "Drop & start",
    });
    if (!res) return;
    const error = await this.db.drop(ws.db);
    if (error) {
      await this.dialogs.open({
        title: "Drop failed",
        message: error,
        okLabel: "OK",
        cancelLabel: null,
      });
      return;
    }
    await this.start(ws);
  }

  openTerminalPane(ws: WorkspaceConfig): void {
    this.pane.set("terminal");
    if (this.termUrl) this.config.workspace(ws.id)?.touchActivity();
  }

  // external mode: odoo is launched by hand, goo never knows when main is up
  hasUrlButtons(ws: WorkspaceConfig): boolean {
    return this.isWt(ws) || this.config.config.launch_mode !== "external";
  }

  // the detail header's buttons (configured in the Config tab's "Workspace links")
  get workspaceLinks(): WorkspaceLink[] {
    return (this.config.config.workspace_links || []).filter((l) => l.label && l.path);
  }

  // a workspace link's URL on `ws`'s own server; "" while it isn't running
  linkUrl(ws: WorkspaceConfig, path: string): string {
    return this.isWt(ws) ? this.wt.link(ws, path) : this.mainLink(ws, path);
  }

  // the odoo.com task id the workspace names ("" when none)
  taskIdOf(ws: WorkspaceConfig): string {
    return taskId(...this.taskTexts(ws));
  }

  // where the workspace may name its odoo.com task: its branches, then its PRs' titles / bodies
  taskTexts(ws: WorkspaceConfig): (string | undefined)[] {
    const prs = this.prRows(ws).map((r) => r.pr);
    return [
      ...(ws.checkouts || []).map((c) => c.branch),
      ...prs.map((pr) => pr.title),
      ...prs.map((pr) => pr.body),
    ];
  }

  // the main server's link: its container's nginx host in docker mode, else the
  // one odoo on localhost:8069; only while it runs
  mainLink(ws: WorkspaceConfig, path: string): string {
    const server = this.store.serverFor(ws);
    if (server?.state !== "running") return "";
    const base =
      this.config.config.launch_mode === "docker"
        ? this.wt.dockerSlugUrl(server.docker_container)
        : "http://localhost:8069/";
    return autologinLink(base, path, this.config.config.autologin_links !== false);
  }

  open(url: string): void {
    if (url) window.open(url, "_blank", "noopener");
  }

  openWorkspaceUrl(ws: WorkspaceConfig, url: string): void {
    if (!url) return;
    this.config.workspace(ws.id)?.touchActivity();
    this.open(url);
  }

  // run a header-menu action then close the overflow menu
  headMenu(fn: () => unknown): void {
    this.menuOpen.set(false);
    fn();
  }

  // ── drop the workspace's database (header ⋮ menu) ─────────────────────────────
  // guarded: the db must exist and the workspace's server must be stopped — the
  // server runs ON that database, so dropping under it is forbidden rather than
  // silently stopping it
  dbExists(ws: WorkspaceConfig): boolean {
    return !!ws.db && this.db.databases().some((d) => d.name === ws.db);
  }

  canDropDb(ws: WorkspaceConfig): boolean {
    return this.dbExists(ws) && !this.isLive(ws);
  }

  dropDbTitle(ws: WorkspaceConfig): string {
    if (!ws.db) return "no database set for this workspace";
    if (!this.dbExists(ws)) return `database "${ws.db}" does not exist`;
    if (this.isLive(ws)) return "stop the server first — it is running on this database";
    return `drop database "${ws.db}"`;
  }

  async dropDb(ws: WorkspaceConfig) {
    if (!this.canDropDb(ws)) return;
    // goo's own "in use" guard (canDropDb → isLive) only ever sees ITS OWN
    // subprocess/container — under launch_mode "external" a server launched by
    // hand never registers there, so check for one directly before the confirm
    let message = "This permanently deletes the database. This cannot be undone.";
    if (this.config.config.launch_mode === "external") {
      const ext = await this.wt.checkDbInUse(ws.db);
      if (ext?.running)
        message = `An external server appears to be running against "${ws.db}" right now${ext.url ? ` (${ext.url})` : ""}. Dropping it may break that running instance. ${message}`;
    }
    const res = await this.dialogs.open({
      title: `Drop "${ws.db}"?`,
      message,
      okLabel: "Drop",
    });
    if (!res) return;
    const error = await this.db.drop(ws.db);
    if (error)
      await this.dialogs.open({
        title: "Drop failed",
        message: error,
        okLabel: "OK",
        cancelLabel: null,
      });
  }

  removeBlocked(ws: WorkspaceConfig): boolean {
    if (this.isWt(ws)) return this.isLive(ws);
    return this.isLoaded(ws);
  }

  removeTitle(ws: WorkspaceConfig): string {
    if (this.isWt(ws))
      return this.isLive(ws) ? "stop the server first" : "remove the worktree + workspace";
    return this.isLoaded(ws) ? "the loaded workspace cannot be removed" : "remove the workspace";
  }

  async remove(ws: WorkspaceConfig) {
    if (this.removeBlocked(ws)) return;
    if (this.isWt(ws)) return this.wt.remove(ws);
    // main-located: the shared delete dialog (branches / PRs / db cleanup)
    const ids = new Set((ws.checkouts || []).map((c) => c.repo));
    await Promise.all([
      this.code.load(false, ids, ids, null, this._headKeys([ws])),
      this.db.load(),
    ]);
    return deleteWorkspaceDialog(ws, {
      config: this.config,
      code: this.code,
      db: this.db,
      eventLog: this.eventLog,
      repoMap: this.repoMap,
      isActive: this.isLoaded(ws),
      dialogs: this.dialogs,
      wt: this.wt,
      server: this.server,
    });
  }

  // ── terminal gating: never show another workspace's server PTY ───────────────
  get termUrl(): string {
    const ws = this.sel;
    if (!ws) return "";
    if (this.isWt(ws)) {
      // the backend entry (and its PTY) exists only once the server has run
      return this.stateOf(ws) === "stopped"
        ? ""
        : `ws://${location.host}/api/terminal?workspace=${encodeURIComponent(ws.id)}`;
    }
    return this.isLoaded(ws) ? `ws://${location.host}/api/terminal?workspace=main` : "";
  }

  get termHint(): string {
    if (this.sel && this.isWt(this.sel))
      return "Start this workspace's server to attach a terminal.";
    return "This workspace isn't loaded — the main terminal belongs to the loaded workspace.";
  }

  // ── edit dialog (both locations) ─────────────────────────────────────────────
  async edit(ws: WorkspaceConfig) {
    const res = await this.dialogs.open({
      title: `Edit "${ws.name}"`,
      okLabel: "Save",
      validate: (v) => {
        const name = (v.name || "").trim();
        if (!name) return "a name is required";
        if ((this.config.config.workspaces || []).some((w) => w.name === name && w.id !== ws.id))
          return `a workspace named "${name}" already exists`;
        if (!repoBranchList.parse((v.config || "").trim()).length) return "a config is required";
        return "";
      },
      fields: [
        { key: "name", type: "text", label: "Name", value: ws.name },
        {
          key: "repos",
          type: "repo-checks",
          label: "Repositories",
          value: ws.checkouts.map((c) => c.repo),
          options: this.config.config.repos.map((r) => ({ value: r.id, label: r.id })),
          // a newly ticked repo gets the workspace's branch (its first checkout's);
          // the repos already there keep theirs
          onChange: (repoIds, values) => ({
            config: configFromRepos(
              repoIds,
              repoBranchList.parse(values.config || "")[0]?.branch || values.name.trim(),
              values.config,
              true,
            ),
          }),
        },
        {
          key: "config",
          type: "text",
          label: "Config",
          value: repoBranchList.format(ws.checkouts),
          placeholder: "community:master,enterprise:master",
        },
        { key: "db", type: "text", label: "Database", value: ws.db || "" },
        { key: "args", type: "text", label: "Start args", value: ws.on_create_args || "" },
        ...(this.config.config.launch_mode === "external"
          ? []
          : [
              {
                key: "demoData",
                type: "checkbox" as const,
                label: "Demo data",
                value: ws.demo_data ?? true,
              },
            ]),
        ...(this.categoriesEnabled
          ? [
              {
                key: "category",
                type: "select" as const,
                label: "Category",
                placeholder: "— none —",
                options: categoryOptions(this.config),
                value: ws.category || "",
              },
            ]
          : []),
      ],
    });
    if (!res) return;
    const checkouts = repoBranchList.parse(res.config.trim());
    const had = new Set(ws.checkouts.map((c) => c.repo));
    // a repo added here only joins the workspace once its checkout exists
    if (
      !(await this.wt.addRepos(
        ws,
        checkouts.filter((c) => !had.has(c.repo)),
      ))
    )
      return;
    this.config.workspace(ws.id)?.applyEdit({
      name: res.name.trim(),
      checkouts,
      db: (res.db || "").trim(),
      on_create_args: (res.args || "").trim(),
      ...(this.config.config.launch_mode === "external" ? {} : { demo_data: !!res.demoData }),
      ...(this.categoriesEnabled ? { category: res.category || "" } : {}),
    });
  }

  // ── new workspace (unified: template picker + location) ─────────────────────
  _dialogPlugins() {
    return {
      config: this.config,
      dialogs: this.dialogs,
      db: this.db,
      code: this.code,
      eventLog: this.eventLog,
      wt: this.wt,
      server: this.server,
    };
  }

  create() {
    return startNewWorkspace(this._dialogPlugins());
  }

  adoptCheckout() {
    return adoptCurrentCheckout(this._dialogPlugins());
  }
}
