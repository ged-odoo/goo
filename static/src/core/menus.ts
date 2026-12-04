import { Component, onMounted, onPatched, signal, xml } from "@odoo/owl";
import { appBus } from "./common.ts";

// The appBus payloads that open these menus (dispatched by the screens as
// `new CustomEvent(name, { detail })`): the anchor's rect + the items to list.

// one "action-menu" entry: a link opening `href` in a new tab, or a button
export interface MenuAction {
  label: string;
  href?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

export interface ActionMenuDetail {
  rect: DOMRect;
  actions: MenuAction[];
}

// one "ci-menu" row: a PR's CI check
export interface CiCheck {
  context: string;
  state?: string; // success | failure | pending | … (unknown when unset)
  url?: string;
}

export interface CiMenuDetail {
  rect: DOMRect;
  checks: CiCheck[];
}

// one "mb-menu" row: a repo's mergebot status
export interface MbRow {
  repo: string;
  state: string;
  detail?: string; // the unmet requirements, e.g. "Review, CI"
  cls: string; // the badge color category (mbCategory)
  url?: string;
}

export interface MbMenuDetail {
  rect: DOMRect;
  rows: MbRow[];
}

type Timer = ReturnType<typeof setTimeout>;

// Places a fixed-positioned menu against its opener's rect, clamped to the
// viewport: below it, or above when it would overflow the bottom; its left edge
// on the opener's, or its right edge with alignRight. Called once the menu holds
// its items: their size is only known then.
function placeMenu(el: HTMLElement, rect: DOMRect, alignRight = false): void {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let top = rect.bottom + 4;
  if (top + h > window.innerHeight - 12) top = Math.max(12, rect.top - h - 4);
  el.style.top = `${top}px`;
  const left = alignRight ? rect.right - w : rect.left;
  el.style.left = `${Math.max(12, Math.min(left, window.innerWidth - w - 12))}px`;
}

// One menu open at a time: opening one closes the others ("menu-open" on the
// appBus names the menu that opened).
function closeOnOtherMenu(menu: { close(): void }): void {
  appBus.addEventListener("menu-open", (e) => {
    if ((e as CustomEvent<unknown>).detail !== menu) menu.close();
  });
}

function announceOpen(menu: object): void {
  appBus.dispatchEvent(new CustomEvent("menu-open", { detail: menu }));
}

export class ActionMenu extends Component {
  static template = xml`
    <div class="dash-menu action-menu" t-att-class="{hidden: !this.open()}" t-on-click.stop="() => {}">
      <t t-foreach="this.actions()" t-as="a" t-key="a_index">
        <a t-if="a.href" class="dash-menu-item" t-att-href="a.href" target="_blank" rel="noopener"
           t-att-title="a.title || ''" t-on-click="() => this.open.set(false)" t-out="a.label"/>
        <button t-else="" class="dash-menu-item"
                t-att-class="{danger: a.danger}" t-att-disabled="a.disabled" t-att-title="a.title || ''"
                t-on-click="() => this.select(a)" t-out="a.label"/>
      </t>
    </div>`;

  open = signal(false);
  actions = signal<MenuAction[]>([]);
  _el: HTMLElement | null = null;
  _anchor: DOMRect | null = null; // the opener's rect, placed against once rendered

  setup() {
    onMounted(() => {
      this._el = document.querySelector<HTMLElement>(".action-menu");
      appBus.addEventListener("action-menu", (e) =>
        this.openMenu((e as CustomEvent<ActionMenuDetail>).detail),
      );
      document.addEventListener("click", () => this.close());
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.close();
      });
      closeOnOtherMenu(this);
    });
    // place once the DOM holds the new items: their size is only known then
    onPatched(() => this.place());
  }

  close() {
    this.open.set(false);
  }

  openMenu({ rect, actions }: ActionMenuDetail) {
    announceOpen(this);
    this._anchor = rect;
    this.actions.set(actions);
    this.open.set(true);
  }

  // right-aligned to the kebab
  place() {
    if (this._anchor && this._el && this.open()) placeMenu(this._el, this._anchor, true);
  }

  select(a: MenuAction) {
    if (a.disabled) return;
    this.open.set(false);
    a.onClick?.();
  }
}

// ─────────────────────────── CI breakdown popover ────────────────────────────

// The full per-check CI status of a PR (runbot, style, lint, security, install,
// upgrade, l10n…), each row linking to its build. Opened via the appBus
// "ci-menu" event with an anchor rect + the checks list, on hover or click (a
// click elsewhere closes it); fixed-positioned (like ActionMenu) so it escapes
// overflow-clipped containers.

export class CiMenu extends Component {
  static template = xml`
    <div class="dash-menu ci-menu" t-att-class="{hidden: !this.open()}" t-on-click.stop="() => {}"
         t-on-mouseenter="() => this.cancelClose()" t-on-mouseleave="() => this.scheduleClose()">
      <a t-foreach="this.checks()" t-as="c" t-key="c_index" class="ci-menu-item" t-att-class="c.state || 'unknown'"
         t-att-href="c.url || undefined" t-att-target="c.url ? '_blank' : undefined">
        <span class="ci-menu-dot"/>
        <span class="ci-menu-ctx" t-out="c.context"/>
        <span class="ci-menu-state" t-out="this.stateLabel(c.state)"/>
      </a>
    </div>`;

  open = signal(false);
  checks = signal<CiCheck[]>([]);
  _el: HTMLElement | null = null;
  _anchor: DOMRect | null = null; // the opener's rect, placed against once rendered
  _closeTimer: Timer | null = null;

  setup() {
    onMounted(() => {
      this._el = document.querySelector<HTMLElement>(".ci-menu");
      // opened on badge hover; lingers briefly on leave so the mouse can cross the
      // gap into the popover (to use its per-check build links)
      appBus.addEventListener("ci-menu", (e) =>
        this.openMenu((e as CustomEvent<CiMenuDetail>).detail),
      );
      appBus.addEventListener("ci-menu-hide", () => this.scheduleClose());
      document.addEventListener("click", () => this.close());
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.close();
      });
      closeOnOtherMenu(this);
    });
    onPatched(() => this.place());
  }

  cancelClose() {
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
  }

  scheduleClose() {
    this.cancelClose();
    this._closeTimer = setTimeout(() => this.open.set(false), 180);
  }

  close() {
    this.cancelClose();
    this.open.set(false);
  }

  openMenu({ rect, checks }: CiMenuDetail) {
    this.cancelClose(); // moving onto another badge cancels the pending close
    announceOpen(this);
    this._anchor = rect;
    this.checks.set(checks);
    this.open.set(true);
    this.place(); // already rendered when reopened on the same checks (no patch)
  }

  place() {
    if (this._anchor && this._el && this.open()) placeMenu(this._el, this._anchor);
  }

  stateLabel(state: string): string {
    const labels: Record<string, string> = { success: "ok", failure: "ko", pending: "running" };
    return labels[state] || "—";
  }
}

// ─────────────────────────── Mergebot breakdown popover ──────────────────────

// The per-repo mergebot status of a target's PRs (one row per repo), each linking
// to its mergebot page; a blocked row also shows its unmet requirements. Opened
// via the appBus "mb-menu" event with an anchor rect + the rows list;
// fixed-positioned (like CiMenu) so it escapes overflow-clipped containers.

export class MbMenu extends Component {
  static template = xml`
    <div class="dash-menu mb-menu" t-att-class="{hidden: !this.open()}"
         t-on-mouseenter="() => this.cancelClose()" t-on-mouseleave="() => this.scheduleClose()">
      <a t-foreach="this.rows()" t-as="r" t-key="r_index" class="ci-menu-item mb-menu-item" t-att-class="r.cls"
         t-att-href="r.url || undefined" t-att-target="r.url ? '_blank' : undefined">
        <span class="ci-menu-dot"/>
        <span class="ci-menu-ctx" t-out="r.repo"/>
        <span class="ci-menu-state" t-out="this.label(r)"/>
      </a>
    </div>`;

  open = signal(false);
  rows = signal<MbRow[]>([]);
  _el: HTMLElement | null = null;
  _anchor: DOMRect | null = null; // the opener's rect, placed against once rendered
  _closeTimer: Timer | null = null;

  setup() {
    onMounted(() => {
      this._el = document.querySelector<HTMLElement>(".mb-menu");
      // opened on badge hover; lingers briefly on leave so the mouse can cross the
      // gap into the popover (to use its per-repo mergebot links)
      appBus.addEventListener("mb-menu", (e) =>
        this.openMenu((e as CustomEvent<MbMenuDetail>).detail),
      );
      appBus.addEventListener("mb-menu-hide", () => this.scheduleClose());
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.close();
      });
      closeOnOtherMenu(this);
    });
    onPatched(() => this.place());
  }

  cancelClose() {
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
  }

  scheduleClose() {
    this.cancelClose();
    this._closeTimer = setTimeout(() => this.open.set(false), 180);
  }

  close() {
    this.cancelClose();
    this.open.set(false);
  }

  openMenu({ rect, rows }: MbMenuDetail) {
    this.cancelClose(); // moving onto another badge cancels the pending close
    announceOpen(this);
    this._anchor = rect;
    this.rows.set(rows);
    this.open.set(true);
    this.place(); // already rendered when reopened on the same rows (no patch)
  }

  place() {
    if (this._anchor && this._el && this.open()) placeMenu(this._el, this._anchor);
  }

  // "blocked · Review, CI" — the state word, plus the unmet requirements when present
  label(r: MbRow): string {
    return r.detail ? `${r.state} · ${r.detail}` : r.state;
  }
}

// ─────────────────────────── Remote branch dialog ────────────────────────────
// Search for a branch on GitHub across all configured repos, select one, then
// hand back { branch, repos } to the caller to create a local tracking branch.
