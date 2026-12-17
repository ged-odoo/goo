import {
  Component,
  EventBus,
  markup,
  onMounted,
  onWillUnmount,
  usePlugin,
  useProps,
  signal,
  t,
  useEffect,
  xml,
} from "@odoo/owl";
import type { PluginInstance, Signal, Type } from "@odoo/owl";
import { CodePlugin } from "./code_plugin.ts";
import { DialogPlugin } from "./dialog_plugin.ts";
import { ServerPlugin } from "./server_plugin.ts";
import { StorePlugin } from "./store_plugin.ts";
import type { LogBuffer } from "./log_buffer.ts";
import type { TabConfig } from "./config.ts";

export const appBus = new EventBus();

export const m = (s: string) => markup(s);

// map a mergebot state string to its color category (the badge's CSS class)

export type MbCategory = "merged" | "ready" | "progress" | "blocked" | "other";

export function mbCategory(s: string): MbCategory {
  if (s === "merged") return "merged";
  if (["ready", "approved", "validated", "mergeable", "reviewed"].includes(s)) return "ready";
  if (["staged", "staging", "squashed", "pending"].includes(s)) return "progress";
  if (["blocked", "error"].includes(s)) return "blocked";
  return "other";
}

// has mergebot acknowledged an r+ that hasn't since been invalidated? Doesn't
// matter who posted it. NOT simply "state isn't blocked": mergebot's aggregate
// state is the WORST unmet requirement (e.g. a PR can be r+'d and still show
// "blocked" because CI hasn't passed yet) — so check the "Review" requirement
// itself, via `details` (MergebotService._blocked_reasons — the comma-joined
// list of what's currently unmet, e.g. "CI" or "Review, CI"), not the badge word.
export function mbIsRPlus(state: string | null | undefined, details?: string | null): boolean {
  if (!state) return false;
  if (state === "merged") return true;
  return !/review/i.test(details || "");
}

export const ICONS = {
  refresh: `<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-.6 4"/><polyline points="20 4 20 11 13 11"/></svg>`,
  clear: `<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13h10l1-13"/></svg>`,
  copy: `<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`,
  star: `<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8-4.2-4.1 5.9-.9z"/></svg>`,
  server: `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><circle cx="7" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="7" cy="16.5" r="1" fill="currentColor" stroke="none"/></svg>`,
  code: `<svg viewBox="0 0 24 24"><polyline points="8.5 8 4.5 12 8.5 16"/><polyline points="15.5 8 19.5 12 15.5 16"/></svg>`,
  target: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><line x1="12" y1="1.5" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22.5"/><line x1="1.5" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22.5" y2="12"/></svg>`,
  branches: `<svg viewBox="0 0 24 24"><line x1="6" y1="4" x2="6" y2="15"/><circle cx="6" cy="18" r="2.6"/><circle cx="18" cy="6" r="2.6"/><path d="M18 8.6c0 5.4-4 5.4-9 7.4"/></svg>`,
  pr: `<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="6" y1="9" x2="6" y2="15"/><circle cx="18" cy="18" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/></svg>`,
  todo: `<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><polyline points="8 9 10 11 14 7"/><line x1="8" y1="16" x2="16" y2="16"/></svg>`,
  list: `<svg viewBox="0 0 24 24"><line x1="8" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="8" y1="18" x2="20" y2="18"/><line x1="4" y1="6" x2="4" y2="6"/><line x1="4" y1="12" x2="4" y2="12"/><line x1="4" y1="18" x2="4" y2="18"/></svg>`,
  kanban: `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="5" height="16" rx="1"/><rect x="9.5" y="4" width="5" height="11" rx="1"/><rect x="16" y="4" width="5" height="14" rx="1"/></svg>`,
  tests: `<svg viewBox="0 0 24 24"><path d="M9 3h6"/><path d="M10 3v6.5L4.8 18a2 2 0 0 0 1.8 3h10.8a2 2 0 0 0 1.8-3L14 9.5V3"/><path d="M7.5 14h9"/></svg>`,
  databases: `<svg viewBox="0 0 24 24"><ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/><path d="M4 11.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>`,
  addons: `<svg viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5"/><path d="M12 12v9"/></svg>`,
  assets: `<svg viewBox="0 0 24 24"><polygon points="12 2 22 7 12 12 2 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
  config: `<svg viewBox="0 0 24 24"><line x1="4" y1="8" x2="20" y2="8"/><line x1="4" y1="16" x2="20" y2="16"/><circle cx="15" cy="8" r="2.4" class="knob"/><circle cx="9" cy="16" r="2.4" class="knob"/></svg>`,
  sort: `<svg viewBox="0 0 24 24"><line x1="4" y1="6" x2="14" y2="6"/><line x1="4" y1="12" x2="11" y2="12"/><line x1="4" y1="18" x2="8" y2="18"/><line x1="18" y1="5" x2="18" y2="19"/><polyline points="15 16 18 19 21 16"/></svg>`,
  kebab: `<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.7" fill="currentColor" stroke="none"/></svg>`,
  search: `<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16" y2="16"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>`,
  chevronLeft: `<svg viewBox="0 0 24 24"><polyline points="15 6 9 12 15 18"/></svg>`,
  chevronRight: `<svg viewBox="0 0 24 24"><polyline points="9 6 15 12 9 18"/></svg>`,
  check: `<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>`,
  push: `<svg viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="6 11 12 5 18 11"/></svg>`,
  play: `<svg viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>`,
  stop: `<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/></svg>`,
  external: `<svg viewBox="0 0 24 24"><path d="M7 17 17 7M9 7h8v8"/></svg>`,
  journal: `<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><line x1="8" y1="8" x2="16" y2="8"/><line x1="8" y1="12" x2="16" y2="12"/><line x1="8" y1="16" x2="13" y2="16"/></svg>`,
  terminal: `<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="6 9 10 12 6 15"/><line x1="12" y1="15" x2="18" y2="15"/></svg>`,
  claude: `<svg viewBox="0 0 24 24"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.2 6.2l2.1 2.1M15.7 15.7l2.1 2.1M17.8 6.2l-2.1 2.1M8.3 15.7l-2.1 2.1"/><circle cx="12" cy="12" r="3"/></svg>`,
  history: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><line x1="2.5" y1="12" x2="8.8" y2="12"/><line x1="15.2" y1="12" x2="21.5" y2="12"/></svg>`,
  info: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16.5"/><circle cx="12" cy="7.8" r="0.6" fill="currentColor" stroke="none"/></svg>`,
  worktree: `<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.4"/><line x1="6" y1="8.4" x2="6" y2="20"/><path d="M6 12h6a2 2 0 0 1 2 2v1"/><rect x="14" y="9" width="7" height="6" rx="1.5"/></svg>`,
  memory: `<svg viewBox="0 0 24 24"><polyline points="2 17 6 11 10 13 14 7 18 10 22 4"/><polyline points="22 4 22 9 17 9"/></svg>`,
  ci: `<svg viewBox="0 0 24 24"><path d="M3 12h4l2 5 3-11 2.5 8 1.5-4h5"/></svg>`,
  eye: `<svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>`,
  // a fixed-color hazard triangle (not currentColor) — it should read as "yellow
  // warning sign" regardless of hover/active state, so only its opacity toggles
  warning: `<svg viewBox="0 0 24 24"><path d="M12 3 22.5 20.5H1.5Z" fill="#f5c518" stroke="#c8960a" stroke-width="0.6" stroke-linejoin="round"/><rect x="11.1" y="9.5" width="1.8" height="5.5" rx="0.9" fill="#1f1f1f"/><circle cx="12" cy="17" r="1.05" fill="#1f1f1f"/></svg>`,
  // a PR by someone outside the repo's org: a person with a "+" (an outside contributor)
  contributor: `<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="16" y1="11" x2="22" y2="11"/></svg>`,
  // sidebar collapse/expand toggle: a double chevron (points left; CSS flips it
  // when collapsed so it points right = "expand")
  collapse: `<svg viewBox="0 0 24 24"><polyline points="13 17 8 12 13 7"/><polyline points="18 17 13 12 18 7"/></svg>`,
};

export interface NavItem {
  id: string;
  label: string;
  icon: string;
  optIn?: boolean; // hidden until enabled in the Tabs editor
}

export const NAV: NavItem[] = [
  { id: "workspaces", label: "Workspaces", icon: ICONS.worktree },
  { id: "branches", label: "Branches & PRs", icon: ICONS.branches },
  // NOTE: the route id is "review-queue", not "reviews" — router_plugin.ts's
  // ALIASES already redirects the retired "reviews" hash (old PR-review
  // feature) to "branches", so reusing that id here would silently bounce
  // this screen back to Branches & PRs.
  { id: "review-queue", label: "Reviews", icon: ICONS.eye, optIn: true },
  { id: "todo", label: "Todo", icon: ICONS.todo, optIn: true },
  { id: "databases", label: "Databases", icon: ICONS.databases },
  { id: "memory", label: "Memory", icon: ICONS.memory, optIn: true },
  { id: "ci", label: "CI", icon: ICONS.ci, optIn: true },
  { id: "config", label: "Configuration", icon: ICONS.config },
];
// Merge a saved tab config with NAV → the ordered list of tab ids to show. The
// user's order is preserved for tabs they've configured; any NAV tab missing from
// their config (e.g. a newly-shipped one) is inserted at its natural NAV position
// — right after its NAV predecessor — instead of tacked on at the end.

export function mergedTabIds(configured: readonly { id: string }[] | null | undefined): string[] {
  const inNav = new Set(NAV.map((n) => n.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of configured || []) {
    if (!inNav.has(t.id) || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t.id);
  }
  let anchor = -1; // index in `out` of the last NAV tab we've placed/seen
  for (const n of NAV) {
    const idx = out.indexOf(n.id);
    if (idx !== -1) {
      anchor = idx;
    } else {
      out.splice(++anchor, 0, n.id);
    }
  }
  return out;
}

// The sidebar tabs, in order: the saved tab config (order + visibility, see TabsEditor)
// merged with NAV (see mergedTabIds). An unconfigured tab defaults to visible, except
// opt-in tabs, hidden until enabled in the Tabs editor. Configuration is always shown.
export function visibleNav(configured: readonly TabConfig[] | null | undefined): NavItem[] {
  const meta: Record<string, NavItem> = Object.fromEntries(NAV.map((n) => [n.id, n]));
  const cfg = Object.fromEntries((configured || []).map((t) => [t.id, t]));
  const shown = (id: string) =>
    id === "config" || (cfg[id] ? cfg[id].visible !== false : !meta[id].optIn);
  if (!configured || !configured.length) return NAV.filter((n) => shown(n.id));
  const out = mergedTabIds(configured)
    .filter((id) => shown(id))
    .map((id) => meta[id]);
  if (!out.some((n) => n.id === "config")) out.push(meta.config);
  return out;
}
// ─────────────────────────── Topbar ───────────────────────────

export class LogConsole extends Component {
  static template = xml`
    <section class="console" t-att-class="this.consoleClass">
      <div t-if="!this.props.bare" class="log-toolbar">
        <span class="console-title"><span class="cdot" t-att-class="{on: this.live}"/><t t-out="this.props.title"/></span>
        <div class="toolbar-right">
          <label class="toggle" t-att-class="{on: this.props.buffer.autoScroll()}" t-on-click="() => this.toggleAuto()"><span class="switch"/>Autoscroll</label>
          <button class="tool-btn" t-on-click="() => this.props.buffer.clear()"><t t-out="this.clearIcon"/>Clear</button>
        </div>
      </div>
      <div class="log-host" t-ref="this.host"/>
    </section>`;

  props = useProps({
    title: t.string(),
    buffer: t.any() as Type<LogBuffer>, // a plugin-owned LogBuffer (not validated at runtime)
    extraClass: t.string().optional(),
    bare: t.boolean().optional(),
  });

  server = usePlugin(ServerPlugin);
  host = signal.ref(HTMLElement);
  clearIcon = m(ICONS.clear);

  setup() {
    onMounted(() => {
      this.host()!.appendChild(this.props.buffer.el); // the always-rendered log-host div
      this.props.buffer.restore();
    });
    onWillUnmount(() => {
      this.props.buffer.savedScroll = this.props.buffer.el.scrollTop;
    });
  }

  get live() {
    return this.server.status().state === "running";
  }

  get consoleClass() {
    return [this.props.extraClass, this.props.bare ? "bare" : ""].filter(Boolean).join(" ");
  }

  toggleAuto() {
    const b = this.props.buffer;
    b.autoScroll.set(!b.autoScroll());
    if (b.autoScroll()) b.toBottom();
  }
}

// ─────────────────────────── Search box ───────────────────────────

// Reusable search input with a clear (✕) button; `value` is a signal.
// placeholder (optional) defaults to "Search…".

export class SearchBox extends Component {
  static template = xml`
    <div class="search-box">
      <span class="search-icon" t-out="this.searchIcon"/>
      <input type="text" t-att-value="this.props.value()" autocomplete="off" t-att-placeholder="this.props.placeholder || 'Search…'"
             t-on-input="ev => this.props.value.set(ev.target.value)"/>
      <button t-if="this.props.value()" class="search-clear" title="clear search" t-on-click="() => this.props.value.set('')">✕</button>
    </div>`;

  props = useProps({
    value: t.any() as Type<Signal<string>>, // not validated at runtime
    placeholder: t.string().optional(),
  });

  searchIcon = m(ICONS.search);
}

// ─────────────────────────── Dirty badge + menu ──────────────────────────────

export class DirtyBadge extends Component {
  static template = xml`
    <button class="dirty-badge" t-on-click.stop="(ev) => this.openMenu(ev)" title="uncommitted changes">dirty</button>`;

  // workspaceId (optional): set for a worktree workspace's checkout, so the
  // menu's commit/discard actions refresh ITS OWN branch state afterward
  // instead of the main checkout's (see DirtyMenu / CodePlugin.loadWorktreeBranches)
  props = useProps({ path: t.string(), repo: t.string(), workspaceId: t.string().optional() });
  openMenu(ev: MouseEvent) {
    // currentTarget: the badge <button> the handler is bound to
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    appBus.dispatchEvent(
      new CustomEvent<DirtyMenuDetail>("dirty-menu", {
        detail: {
          rect,
          path: this.props.path,
          repo: this.props.repo,
          workspaceId: this.props.workspaceId || "",
        },
      }),
    );
  }
}

// the appBus "dirty-menu" event's payload: which checkout the menu acts on
interface DirtyMenuDetail {
  rect: DOMRect;
  path: string;
  repo: string;
  workspaceId: string;
}

export class DirtyMenu extends Component {
  static template = xml`
    <div class="dash-menu dirty-menu" t-att-class="{hidden: !this.open()}" t-on-click.stop="() => {}">
      <button class="dash-menu-item" t-on-click="() => this.commitDialog()">Commit</button>
      <button class="dash-menu-item" t-on-click="() => this.wipCommit()">WIP commit</button>
      <button class="dash-menu-item" t-on-click="() => this.amendDialog()">Amend commit</button>
      <button class="dash-menu-item danger" t-on-click="() => this.discard()">Discard changes</button>
    </div>`;

  code = usePlugin(CodePlugin);
  store = usePlugin(StorePlugin);
  dialogs = usePlugin(DialogPlugin);
  open = signal(false);
  _path = ""; // the opened checkout — set by openMenu before any action can run
  _repo = "";
  _workspaceId = ""; // set for a worktree workspace's checkout — see DirtyBadge
  _el: HTMLElement | null = null;

  setup() {
    onMounted(() => {
      this._el = document.querySelector<HTMLElement>(".dirty-menu");
      // appBus "dirty-menu" events are dispatched as CustomEvents (DirtyBadge.openMenu)
      appBus.addEventListener("dirty-menu", (e) =>
        this.openMenu((e as CustomEvent<DirtyMenuDetail>).detail),
      );
      document.addEventListener("click", () => this.open.set(false));
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.open.set(false);
      });
    });
  }

  async openMenu({ rect, path, repo, workspaceId }: DirtyMenuDetail) {
    this._path = path;
    this._repo = repo;
    this._workspaceId = workspaceId || "";
    this.open.set(true);
    await Promise.resolve();
    const el = this._el!; // set in onMounted, before the listener that calls this
    const w = el.offsetWidth;
    el.style.top = `${rect.bottom + 4}px`;
    el.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - w - 12))}px`;
  }

  // prompt for a message (the shared textarea editor — also used by CommitsDialog's
  // reword affordance) then stage everything and commit with it. path/repo are
  // captured before the (async) dialog opens, so a commit started here always
  // targets the repo the menu was opened for, even if another dirty badge is
  // clicked while this one's dialog is still open.
  async commitDialog() {
    this.open.set(false);
    const path = this._path;
    const repo = this._repo;
    const workspaceId = this._workspaceId;
    const message = await editCommitMessage(this.dialogs, {
      title: `Commit — ${repo}`,
      okLabel: "Commit",
    });
    if (!message) return;
    this.code.commit(path, repo, message, workspaceId);
  }

  wipCommit() {
    this.open.set(false);
    this.code.wipCommit(this._path, this._repo, this._workspaceId);
  }

  // the current HEAD commit's subject, for the amend dialog's prefill fallback if
  // fetching the full message fails
  _headSubject() {
    const repo = this._workspaceId
      ? this.store.worktreeRepoStatus(this._workspaceId, this._repo)
      : this.code.branchRepos().find((r) => r.id === this._repo);
    // the callback only runs when `repo` has branches, i.e. when it exists
    const b = (repo?.branches || []).find((x) => x.name === repo!.current);
    return b?.subject || "";
  }

  async amendDialog() {
    this.open.set(false);
    const path = this._path;
    const repo = this._repo;
    const workspaceId = this._workspaceId;
    let initialMessage;
    try {
      initialMessage = await this.code.commitMessage(path);
    } catch {
      initialMessage = this._headSubject();
    }
    const message = await editCommitMessage(this.dialogs, {
      title: `Amend commit — ${repo}`,
      initialMessage,
      okLabel: "Amend",
    });
    if (!message) return;
    this.code.amendCommit(path, repo, message, workspaceId);
  }

  discard() {
    this.open.set(false);
    this.code.discard(this._path, this._repo, this._workspaceId);
  }
}

// Prompt for a commit message via a single-field textarea Dialog — the one
// editor shared by both a fresh "Commit" (initialMessage "") and CommitsDialog's
// reword affordance (initialMessage = the existing message, being edited in
// place). Returns the trimmed message, or null if cancelled/blank.
export async function editCommitMessage(
  dialogs: PluginInstance<typeof DialogPlugin>,
  {
    title,
    initialMessage = "",
    okLabel = "Commit",
  }: { title: string; initialMessage?: string; okLabel?: string },
): Promise<string | null> {
  const res = await dialogs.open({
    title,
    okLabel,
    cls: "commit-msg-dialog",
    validate: (v) => ((v.message || "").trim() ? "" : "a commit message is required"),
    fields: [
      {
        key: "message",
        type: "textarea",
        label: "Message",
        value: initialMessage,
        rows: 8,
        placeholder: "commit message",
      },
    ],
  });
  return res ? res.message.trim() : null;
}

// ─────────────────────────── Shared helpers ───────────────────────────

// resolves with the script's load event, or with nothing when already loaded
export function loadScript(src: string, isLoaded: () => unknown): Promise<Event | void> {
  return new Promise<Event | void>((resolve, reject) => {
    if (isLoaded()) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(s);
  });
}

export interface DragResizeOptions {
  w?: number;
  h?: number;
  // the first position for a (w, h) window; default: centered in the viewport
  place?: ((w: number, h: number) => { x: number; y: number }) | null;
}

export interface DragResize {
  handle: Signal<HTMLElement | null>; // bind to the panel root with t-ref
  onDragStart: (e: MouseEvent) => void;
  onResizeStart: (e: MouseEvent) => void;
}

export function useDragResize({
  w = 780,
  h = 440,
  place = null,
}: DragResizeOptions = {}): DragResize {
  const handle = signal.ref(HTMLElement);
  let x = 0;
  let y = 0;
  let width = w;
  let height = h;
  let placed = false;
  let dragging = false;
  let resizing = false;
  let offX = 0;
  let offY = 0;
  let startX = 0;
  let startY = 0;
  let startW = 0;
  let startH = 0;
  const apply = () => {
    const el = handle();
    if (!el) return;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
  };
  const onMouseMove = (e: MouseEvent) => {
    if (dragging) {
      x = Math.max(0, e.clientX - offX);
      y = Math.max(0, e.clientY - offY);
      apply();
    } else if (resizing) {
      width = Math.max(300, startW + e.clientX - startX);
      height = Math.max(200, startH + e.clientY - startY);
      apply();
    }
  };
  const onMouseUp = () => {
    dragging = false;
    resizing = false;
  };
  onMounted(() => {
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  });
  onWillUnmount(() => {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
  });
  // when the panel root (re)mounts, center it once then write the position
  // directly. The effect runs before the browser paints, so there is no flash;
  // x/y persist in this closure, so a dragged window keeps its spot if reshown.
  useEffect(() => {
    const el = handle();
    if (!el) return;
    if (!placed) {
      const p = place ? place(width, height) : null;
      x = p ? p.x : Math.max(0, Math.floor((window.innerWidth - width) / 2));
      y = p ? p.y : Math.max(0, Math.floor((window.innerHeight - height) / 2));
      placed = true;
    }
    apply();
  });
  return {
    handle,
    onDragStart: (e: MouseEvent) => {
      if (e.button !== 0) return;
      dragging = true;
      offX = e.clientX - x;
      offY = e.clientY - y;
      e.preventDefault();
    },
    onResizeStart: (e: MouseEvent) => {
      if (e.button !== 0) return;
      resizing = true;
      startX = e.clientX;
      startY = e.clientY;
      startW = width;
      startH = height;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
