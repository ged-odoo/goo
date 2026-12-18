// The shared state store — all of it now owl-orm records (observed_models.ts +
// runtime_models.ts), one ORM. The plugins around it are action layers, and
// StorePlugin keeps stable accessors so they're unchanged.
//
//   observed — read-only snapshots of external systems (git branches, GitHub PRs,
//     runbot, mergebot) the backend fetches + caches. Writers preserve the step-4
//     rule: latest fetchedAt wins per id; a full/authoritative fetch drops ids that
//     vanished from its scope. Accessors rebuild the Map-shaped views CodePlugin
//     reads (one shared mergebot map).
//   runtime — live odoo processes/runs the backend owns and mirrors over SSE:
//     OdooServer ("main" | target id) + Run records, each a `data` json snapshot.
//     ServerPlugin/WorkspacePlugin/Tests/Addons are action layers; `workspaceView` is the
//     derived join. (Real fields + the OdooServer→Target twin ride a later pass — the
//     config models live in ConfigPlugin's ORM, this runtime state in StorePlugin's.)

import {
  DETACHED,
  ORM,
  RepoStatus,
  WorktreeRepoStatus,
  PrRepo,
  MergebotStatus,
  RunbotStatus,
} from "./observed_models.ts";
import type {
  ForwardPortRow,
  PrRepoInput,
  RepoState,
  RepoStatusWire,
  RunbotBranchStatus,
} from "./observed_models.ts";
import { OdooServer, Run } from "./runtime_models.ts";
import type { RunSnapshot, ServerSnapshot } from "./runtime_models.ts";
import type { CheckoutConfig, WorkspaceConfig } from "./config.ts";
import type { Model } from "../../../vendor/owl-orm/index.ts";
import type { PullRequest } from "./models.ts";

import { Plugin, computed } from "@odoo/owl";

// an owl-orm model class (the ORM's own constraint on records()/create())
type ModelClass = typeof Model & { id: string };

// what workspaceView/drift/serverFor read off a workspace (config.workspaces shape)
export interface WorkspaceRef {
  id: string;
  location?: string;
  checkouts?: CheckoutConfig[];
}

// one checkout of a workspace joined with its repo's live git state
export interface CheckoutView {
  repo: string;
  branch: string;
  current: string | undefined; // undefined = the repo's state isn't loaded yet
  matches: boolean;
  dirty: boolean;
}

// a workspace joined with its live state (StorePlugin.workspaceView)
export interface WorkspaceView<T extends WorkspaceRef = WorkspaceConfig> {
  target: T;
  checkouts: CheckoutView[];
  server: ServerSnapshot | null;
  db: null;
  run: RunSnapshot | null;
  claude: null;
}

export class StorePlugin extends Plugin {
  static sequence = 0; // the shared store — set up before every plugin that reads it

  // one owl-orm ORM for all of StorePlugin's state — observed (RepoStatus / PrRepo /
  // MergebotStatus / RunbotStatus) and runtime (OdooServer / Run)
  orm = new ORM();

  // in-flight keys, shared across screens so they never double-fetch
  mbPending = new Set<string>();
  rbPending = new Set<string>();

  // ── observed accessors — computeds that rebuild the shapes consumers already read ─
  _repoList = computed(() =>
    this.orm.records(RepoStatus).map((r) => ({
      id: r.id,
      current: r.current(),
      dirty: r.dirty(),
      error: r.error(),
      branches: r.branches(),
      pushGithub: r.pushGithub(),
      ahead: r.ahead(),
      behind: r.behind(),
      fetchedAt: r.fetchedAt(),
    })),
  );

  _prList = computed(() =>
    this.orm.records(PrRepo).map((r) => ({
      id: r.id,
      github: r.github(),
      error: r.error(),
      prs: r.prs(),
      fetchedAt: r.fetchedAt(),
    })),
  );

  // one shared mergebot map every screen reads (aliased on CodePlugin)
  mergebot = computed(() =>
    Object.fromEntries(this.orm.records(MergebotStatus).map((m) => [m.id, m.state()])),
  );

  mbDetails = computed(() =>
    Object.fromEntries(
      this.orm
        .records(MergebotStatus)
        .filter((m) => m.detail() != null)
        .map((m) => [m.id, m.detail()]),
    ),
  );

  mbForwardPorts = computed(() =>
    Object.fromEntries(
      this.orm
        .records(MergebotStatus)
        .filter((m) => m.forwardPorts() != null)
        .map((m) => [m.id, m.forwardPorts()]),
    ),
  );

  runbot = computed(() =>
    Object.fromEntries(this.orm.records(RunbotStatus).map((r) => [r.id, r.status()])),
  );

  repoStatusList(): (RepoState & { id: string })[] {
    return this._repoList();
  }

  prReposList(): {
    id: string;
    github: string;
    error: string | null;
    prs: PullRequest[];
    fetchedAt: number;
  }[] {
    return this._prList();
  }

  // ── observed writers — preserve the step-4 semantics over records ─────────────

  // upsert lookup that ignores deleted records. The ORM's delete() leaves
  // table.datapoints[id] in place and getById reads that registry, so after a
  // delete (e.g. the authoritative drops below) getById returns the dead record —
  // an upsert keyed on it writes into a record that records() excludes, and the
  // value silently vanishes (the disappearing-mergebot-badge bug). Look the id
  // up among the ACTIVE records instead; create() re-registers it cleanly.
  _live<M extends ModelClass>(M: M, id: string): InstanceType<M> | null {
    return this.orm.records(M).find((r) => r.id === id) || null;
  }

  // fold a branch-state fetch into RepoStatus records. `at` is the request-start
  // timestamp: stamping when the read was *requested* makes "latest wins" order a full
  // scan behind a targeted refresh that raced it. A full fetch (authoritative) drops
  // repos that vanished from config.
  mergeRepoStatus(
    repos: RepoStatusWire[],
    at: number,
    { authoritative }: { authoritative?: boolean } = {},
  ): void {
    for (const raw of repos) {
      const fetchedAt = raw.fetchedAt ?? at;
      const rec = this._live(RepoStatus, raw.id);
      if (!rec) {
        this.orm.create(RepoStatus, {
          id: raw.id,
          current: raw.current ?? "",
          dirty: !!raw.dirty,
          error: raw.error ?? null,
          branches: raw.branches ?? [],
          pushGithub: raw.push_github ?? null,
          ahead: raw.ahead ?? 0,
          behind: raw.behind ?? 0,
          fetchedAt,
        });
      } else if (rec.fetchedAt() <= fetchedAt) {
        // latest wins — a stale response can't clobber a fresher one
        rec.current.set(raw.current ?? "");
        rec.dirty.set(!!raw.dirty);
        rec.error.set(raw.error ?? null);
        rec.branches.set(raw.branches ?? []);
        rec.pushGithub.set(raw.push_github ?? null);
        rec.ahead.set(raw.ahead ?? 0);
        rec.behind.set(raw.behind ?? 0);
        rec.fetchedAt.set(fetchedAt);
      }
    }
    if (authoritative) {
      const seen = new Set(repos.map((r) => r.id));
      for (const rec of this.orm.records(RepoStatus)) if (!seen.has(rec.id)) this.orm.delete(rec);
    }
  }

  // fold a worktree-scoped branch-state fetch into WorktreeRepoStatus records
  // — same step-4 upsert as mergeRepoStatus, but never authoritative (a
  // worktree-scoped fetch only ever touches its own repos' rows, in their own
  // table, so it can't and shouldn't drop anything).
  mergeWorktreeRepoStatus(repos: RepoStatusWire[], at: number): void {
    for (const raw of repos) {
      const fetchedAt = raw.fetchedAt ?? at;
      // a detached HEAD (a review worktree) is on no branch: list its commit as one
      const branches = [...(raw.branches ?? [])];
      if (raw.current === DETACHED)
        branches.push({
          name: DETACHED,
          date: raw.head_date ?? "",
          subject: raw.head_subject ?? "",
          sha: raw.head_sha ?? "",
          remote: false,
          synced: false,
        });
      const rec = this._live(WorktreeRepoStatus, raw.id);
      if (!rec) {
        this.orm.create(WorktreeRepoStatus, {
          id: raw.id,
          current: raw.current ?? "",
          dirty: !!raw.dirty,
          error: raw.error ?? null,
          branches,
          pushGithub: raw.push_github ?? null,
          ahead: raw.ahead ?? 0,
          behind: raw.behind ?? 0,
          fetchedAt,
        });
      } else if (rec.fetchedAt() <= fetchedAt) {
        rec.current.set(raw.current ?? "");
        rec.dirty.set(!!raw.dirty);
        rec.error.set(raw.error ?? null);
        rec.branches.set(branches);
        rec.pushGithub.set(raw.push_github ?? null);
        rec.ahead.set(raw.ahead ?? 0);
        rec.behind.set(raw.behind ?? 0);
        rec.fetchedAt.set(fetchedAt);
      }
    }
  }

  // one worktree workspace's own branch-state row for one repo — the
  // composite-keyed WorktreeRepoStatus counterpart to repoStatusList()'s
  // bare-id RepoStatus rows. null if not fetched yet (CodePlugin.loadWorktreeBranches).
  worktreeRepoStatus(workspaceId: string, repoId: string): RepoState | null {
    // _live (not getById): the row doesn't exist yet on first render, before
    // loadWorktreeBranches' fetch lands — getById's plain-object lookup (see
    // Table.datapoints) establishes no subscription on a miss, so the caller
    // never re-renders once the row is created; records()/activeRecords is a
    // real reactive signal chain, so this correctly re-renders when it lands.
    const rec = this._live(WorktreeRepoStatus, `${workspaceId}:${repoId}`);
    if (!rec) return null;
    return {
      current: rec.current(),
      dirty: rec.dirty(),
      error: rec.error(),
      branches: rec.branches(),
      pushGithub: rec.pushGithub(),
      ahead: rec.ahead(),
      behind: rec.behind(),
      fetchedAt: rec.fetchedAt(),
    };
  }

  // drop every composite row for a removed workspace — called from
  // WorkspacePlugin's _removeCleanup, alongside dropServer(tgt.id)
  dropWorktreeRepoStatusFor(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const rec of this.orm.records(WorktreeRepoStatus)) {
      if (rec.id.startsWith(prefix)) this.orm.delete(rec);
    }
  }

  // fold a PR fetch into PrRepo records. Authoritative only over the repos it requested
  // (scopeIds), so a narrowed workspace-scoped load merges into — rather than replaces
  // — the full list, while a full load still drops repos that left the config.
  mergePrRepos(repos: PrRepoInput[], at: number, scopeIds: Set<string>): void {
    for (const raw of repos) {
      const fetchedAt = raw.fetchedAt ?? at;
      const rec = this._live(PrRepo, raw.id);
      if (!rec) {
        this.orm.create(PrRepo, {
          id: raw.id,
          github: raw.github ?? "",
          error: raw.error ?? null,
          prs: raw.prs ?? [],
          fetchedAt,
        });
      } else if (rec.fetchedAt() <= fetchedAt) {
        rec.github.set(raw.github ?? "");
        rec.error.set(raw.error ?? null);
        rec.prs.set(raw.prs ?? []);
        rec.fetchedAt.set(fetchedAt);
      }
    }
    const seen = new Set(repos.map((r) => r.id));
    for (const rec of this.orm.records(PrRepo)) {
      if (scopeIds.has(rec.id) && !seen.has(rec.id)) this.orm.delete(rec);
    }
  }

  mergeMergebot(
    states: Record<string, string> | null | undefined,
    details: Record<string, string | null> | null | undefined,
    forwardPorts: Record<string, ForwardPortRow[]> | null | undefined,
  ): void {
    for (const [k, v] of Object.entries(states || {})) {
      const rec = this._live(MergebotStatus, k);
      if (rec) rec.state.set(v);
      else
        this.orm.create(MergebotStatus, {
          id: k,
          state: v,
          detail: (details || {})[k] ?? null,
          forwardPorts: (forwardPorts || {})[k] ?? null,
        });
    }
    for (const [k, v] of Object.entries(details || {})) {
      const rec = this._live(MergebotStatus, k);
      if (rec) rec.detail.set(v);
      else
        this.orm.create(MergebotStatus, {
          id: k,
          state: (states || {})[k] ?? "",
          detail: v,
          forwardPorts: (forwardPorts || {})[k] ?? null,
        });
    }
    for (const [k, v] of Object.entries(forwardPorts || {})) {
      const rec = this._live(MergebotStatus, k);
      if (rec) rec.forwardPorts.set(v);
      else
        this.orm.create(MergebotStatus, {
          id: k,
          state: (states || {})[k] ?? "",
          detail: (details || {})[k] ?? null,
          forwardPorts: v,
        });
    }
  }

  mergeRunbot(states: Record<string, RunbotBranchStatus> | null | undefined): void {
    for (const [k, v] of Object.entries(states || {})) {
      const rec = this._live(RunbotStatus, k);
      if (rec) rec.status.set(v);
      else this.orm.create(RunbotStatus, { id: k, status: v });
    }
  }

  // ── optimistic local edits (no server round-trip) ─────────────────────────────

  // drop a branch from a repo's snapshot after a local delete, without a refetch
  dropBranch(repoId: string, name: string): void {
    const rec = this._live(RepoStatus, repoId);
    if (rec) rec.branches.set((rec.branches() || []).filter((b) => b.name !== name));
  }

  // mark a PR closed in the view (GitHub's state and mergebot's) after closing it,
  // without a refetch
  closePr(github: string, number: number): void {
    this.mergeMergebot({ [`${github}#${number}`]: "closed" }, {}, {});
    for (const rec of this.orm.records(PrRepo)) {
      if (rec.github() !== github) continue;
      rec.prs.set(
        (rec.prs() || []).map((p) => (p.number === number ? { ...p, state: "closed" } : p)),
      );
    }
  }

  // mark a PR ready for review (draft off) in the view, without a refetch
  readyPr(github: string, number: number): void {
    for (const rec of this.orm.records(PrRepo)) {
      if (rec.github() !== github) continue;
      rec.prs.set((rec.prs() || []).map((p) => (p.number === number ? { ...p, draft: false } : p)));
    }
  }

  // ── runtime: OdooServer / Run records + the derived TargetView join ───────────────

  // fold one server snapshot into its OdooServer record, keyed by id. Spread-merge into
  // the `data` json so a partial SSE update (a worktree carrying only state/port)
  // preserves the fields it omits — notably a worktree's client-only `exists`. The
  // "main" snapshot carries every field. (A record first created from a patch has
  // only the patch's fields — readers treat an absent `state` as "stopped".)
  mergeServer(
    snap: (Pick<ServerSnapshot, "id"> & Partial<ServerSnapshot>) | null | undefined,
  ): void {
    if (!snap || !snap.id) return;
    const rec = this._live(OdooServer, snap.id);
    if (rec) rec.data.set({ ...rec.data(), ...snap });
    else this.orm.create(OdooServer, { id: snap.id, data: { ...snap } });
  }

  // forget a server record (a worktree removed from config)
  dropServer(id: string): void {
    const rec = this._live(OdooServer, id);
    if (rec) this.orm.delete(rec);
  }

  // _live (not getById) — see worktreeRepoStatus above: a workspace's server
  // record doesn't exist until its first SSE "server" snapshot lands, and a
  // render that reads it as null on a miss otherwise never re-renders once it
  // does (drives every Start/Stop button, state dot and "isLive" guard).
  server(id: string): ServerSnapshot | null {
    const rec = this._live(OdooServer, id);
    return rec ? rec.data() : null;
  }

  // the server backing a target: the main process when it's running this target,
  // otherwise the target's own worktree server (or null)
  serverFor(tgt: { id: string }): ServerSnapshot | null {
    const main = this.server("main");
    if (
      main &&
      main.workspace === tgt.id &&
      (main.state === "running" || main.state === "starting")
    ) {
      return main;
    }
    return this.server(tgt.id);
  }

  // fold one run snapshot into its Run record, keyed by run id (SSE "run": running → done/failed)
  mergeRun(snap: RunSnapshot | null | undefined): void {
    if (!snap || !snap.id) return;
    const rec = this._live(Run, snap.id);
    if (rec) rec.data.set({ ...rec.data(), ...snap });
    else this.orm.create(Run, { id: snap.id, data: { ...snap } });
  }

  // every run snapshot (reactive — reads each record's data)
  runs(): RunSnapshot[] {
    return this.orm.records(Run).map((r) => r.data());
  }

  // the currently-running one-shot on a workspace slot, or null. Runs carry the
  // slot they occupy (`server`: "main" | a worktree workspace id).
  activeRun(slot = "main"): RunSnapshot | null {
    for (const r of this.orm.records(Run)) {
      const d = r.data();
      if (d.state === "running" && (d.server ?? "main") === slot) return d;
    }
    return null;
  }

  // the most recent run of a kind (test | install | upgrade) on a slot, running or
  // finished — so a screen still shows its last result after a run of another kind
  // occupied the slot
  latestRunOfKind(kind: string, slot = "main"): RunSnapshot | null {
    let best: RunSnapshot | null = null;
    for (const r of this.orm.records(Run)) {
      const d = r.data();
      if (d.kind !== kind || (d.server ?? "main") !== slot) continue;
      if (!best || (d.started_at || 0) >= (best.started_at || 0)) best = d;
    }
    return best;
  }

  // the aggregate the UI orbits: a target joined with its checkouts' live git state
  // (current branch, does it match, dirty), its server, and the one-shot run holding
  // its slot. db/claude are filled in a later step.
  workspaceView<T extends WorkspaceRef>(tgt: T): WorkspaceView<T> {
    const isWt = tgt.location === "worktree";
    const checkouts = (tgt.checkouts || []).map(({ repo, branch }) => {
      // a worktree's checkout lives in ITS OWN directory (its branch can't also
      // be checked out in the main repo), so its live state comes from the
      // composite-keyed WorktreeRepoStatus row, not the main checkout's RepoStatus.
      // _live (not getById): see worktreeRepoStatus above — the row/repo commonly
      // doesn't exist yet on first render, and getById's plain-object lookup can't
      // pick up its later creation, so the checkout badges (behind/ahead, rebase,
      // "up to date") stay stuck until some unrelated re-render happens to refresh
      // them (e.g. reselecting the workspace).
      const rec = isWt
        ? this._live(WorktreeRepoStatus, `${tgt.id}:${repo}`)
        : this._live(RepoStatus, repo);
      const current = rec ? rec.current() : undefined;
      return { repo, branch, current, matches: current === branch, dirty: !!(rec && rec.dirty()) };
    });
    const active = this.activeRun();
    const run = active && active.workspace === tgt.id ? active : null;
    return {
      target: tgt,
      checkouts,
      server: this.serverFor(tgt),
      db: null,
      run,
      claude: null,
    };
  }

  // intent vs reality: the checkouts of a main-located workspace whose configured
  // branch is NOT what the repo actually has checked out right now. Empty for
  // worktrees (their checkout IS the workspace, immune by construction) and for
  // repos whose git state hasn't loaded yet (current unknown — don't claim drift
  // before knowing). Only meaningful for the LOADED workspace — a non-loaded one's
  // branches naturally differ; callers gate on that.
  drift(ws: WorkspaceRef): CheckoutView[] {
    if (ws.location === "worktree") return [];
    return this.workspaceView(ws).checkouts.filter((c) => c.current !== undefined && !c.matches);
  }
}
