// Branches & PRs across repos: grouped view model and the per-branch actions
// (delete, close PR, push).

import { DEFAULT_CONFIG, BASE_BRANCH_RE } from "./config.ts";
import { repoUrls } from "./config_models.ts";
import { ConfigPlugin } from "./config_plugin.ts";
import { StorePlugin } from "./store_plugin.ts";
import { EventLogPlugin } from "./event_log_plugin.ts";
import { DialogPlugin } from "./dialog_plugin.ts";
import { cacheGet, cachePut } from "./idb.ts";
import { errorMessage, postJSON } from "./utils.ts";
import type { PostJSONError } from "./utils.ts";
import { PullRequest, branchKey } from "./models.ts";
import type { PullRequestWire } from "./models.ts";
import type {
  ForwardPortRow,
  PrRepoWire,
  RepoStatusWire,
  RunbotBranchStatus,
} from "./observed_models.ts";

import { Plugin, usePlugin, signal, computed } from "@odoo/owl";

const PRS_CACHE_KEY = "oo-prs-cache";
const MERGEBOT_CACHE_KEY = "oo-mergebot-cache";
const WORKSPACE_REFRESH_TTL = 10 * 60 * 1000;

// Every `catch (e)` below catches what postJSON / fetch reject with — an Error
// (a PostJSONError for a non-2xx reply) — so `(e as Error).message` is its message.

// the store's PR-repo row view (prRepos())
type PrRepoView = ReturnType<StorePlugin["prReposList"]>[number];

// a PR's identity, as the mergebot loaders take it (a full PullRequest also fits)
export interface PrRef {
  github: string;
  number: number;
}

// whether a merged PR's forward-port chain is done in its repo `github`: every
// matrix row holds merged pulls of it, up to the end or to a closed one (which
// stops the chain) — until then fw-bot keeps adding to it
export function forwardPortsSettled(
  rows: ForwardPortRow[] | null | undefined,
  github: string,
): boolean {
  for (const row of rows || []) {
    const pulls = (row.cells || [])
      .flatMap((c) => c.pulls || [])
      .filter((p) => p.github === github);
    if (pulls.some((p) => /^closed\b/i.test(p.status || ""))) return true;
    if (!pulls.length || !pulls.every((p) => /^merged\b/i.test(p.status || ""))) return false;
  }
  return true;
}

// a one-shot refresh scope: null = none armed, true = everything, a Set = those keys
type RefreshScope = null | true | Set<string>;

// narrows a forced load's runbot / mergebot re-scrape (branch names / "github#number")
export interface StatusScope {
  branches: Set<string>;
  prs: Set<string>;
}

// one repo's copy of a branch, in a BranchGroup
export interface BranchGroupRow {
  repo: string;
  date: string;
  remote: boolean;
  checkedOut: boolean;
}

// a branch name across every repo that has it (groups().list)
export interface BranchGroup {
  branch: string;
  rows: BranchGroupRow[];
  activity: number; // latest commit/PR-update timestamp (ms) across the rows
  base: boolean; // a base branch (master, saas-*, …)
}

// the grouped Branches & PRs view model (groups()); the *ByRepo maps are keyed
// by repo id, prIndex / prsIndex by branchKey(repo, branch)
export interface CodeGroups {
  githubByRepo: Record<string, string | undefined>;
  pathByRepo: Record<string, string>;
  pullRemoteByRepo: Record<string, string>;
  pushRemoteByRepo: Record<string, string>;
  pushGithubByRepo: Record<string, string | null>;
  prIndex: Record<string, PullRequest>; // the principal PR per branch
  prsIndex: Record<string, PullRequest[]>; // every PR per branch, principal first
  errors: PrRepoView[]; // PR repos whose fetch failed
  list: BranchGroup[];
}

// a repo branch to check out (checkout)
export interface RepoBranch {
  repo: string;
  path: string;
  branch: string;
}

// a repo to fetch & rebase onto `base` (rebase)
export interface RebaseRepo {
  repo: string;
  path: string;
  base: string; // the base branch to rebase onto, e.g. "master"
  github?: string;
}

// a repo at an explicit on-disk path (a worktree's own checkout)
export interface RepoPath {
  id: string;
  path: string;
}

// a branch to create (createBranches)
export interface BranchCreateSpec {
  path: string;
  name: string;
  startPoint: string;
  freshStart?: boolean;
}

// one commit of /api/code/log
export interface Commit {
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
  ahead: boolean; // reachable from the ref but not from its base branch
}

// one entry of a rewriteHistory plan (oldest-first)
export interface RebasePlanStep {
  sha: string;
  squash?: boolean;
  drop?: boolean;
  message?: string;
}

// rewriteHistory's thrown error: `inProgress` = a conflict left the rebase mid-flight
export type RewriteHistoryError = PostJSONError & { inProgress?: boolean };

// the instant-paint branch cache (idb.ts)
interface BranchCache {
  at: number;
  branchRepos: ReturnType<StorePlugin["repoStatusList"]>;
}

// the last-known mergebot data (idb.ts), shaped like loadMergebot's reply
interface MergebotCache {
  states: Record<string, string>;
  details: Record<string, string | null>;
  forwardPorts: Record<string, ForwardPortRow[]>;
}

// per-item outcome of the batch git endpoints
interface ItemResult {
  ok: boolean;
  error?: string;
}

export class CodePlugin extends Plugin {
  static sequence = 3;

  config = usePlugin(ConfigPlugin);
  store = usePlugin(StorePlugin); // the shared observed store (branches/PRs/runbot/mergebot)
  eventLog = usePlugin(EventLogPlugin);
  dialogs = usePlugin(DialogPlugin);
  // observed state lives in the store, normalized by identity; these expose it in the
  // shapes the components already read — array views over the keyed maps, and the
  // shared runbot/mergebot signals.
  branchRepos = computed(() => this.store.repoStatusList());
  prRepos = computed(() => this.store.prReposList());
  mergebot = this.store.mergebot; // "github#number" -> mergebot state (one shared copy)
  mbDetails = this.store.mbDetails; // "github#number" -> blocked-reason detail
  mbForwardPorts = this.store.mbForwardPorts; // "github#number" -> subsequent branch rows
  runbot = this.store.runbot; // branch name -> runbot status
  at = signal(0);
  _branchCacheAt = 0; // the cached branch snapshot's stamp, 0 while none is cached
  // branchKey -> a PR resolved by head ref (forward ports / colleagues' PRs the
  // authored `prs()` fetch misses), or null once looked up and none was found (so
  // we don't re-ask). Overlaid onto the authored prIndex in `_groups()`.
  headPrs = signal<Record<string, PullRequest | null>>({});
  loading = signal(false);
  error = signal("");
  busy = signal(false);
  // repo id -> count of slow git operations in flight (branch create incl. its
  // remote fetch, checkout, rebase) — drives the Code tab's per-card "working…"
  // chip so a long fetch doesn't read as a silent failure. Session-local: it
  // tracks the ops THIS browser started.
  working = signal<Record<string, number>>({});
  // one-shot refresh scopes, armed by a forced load(): the next mergebot / runbot
  // fetch re-asks the given keys IN SCOPE (server cache bypassed) instead of only
  // the unknown keys, updating the held records in place — stale-while-revalidate,
  // so the badges never blink out during a refresh. `true` = everything (a
  // full-list refresh); a Set = just those keys (one workspace's refresh must not
  // re-scrape every other workspace's badges). Consumed by the fetch that acts on
  // them, so the have-based dedup (the loop guard) resumes right after.
  _mbRefresh: RefreshScope = null; // null | true | Set<"github#number">
  _rbRefresh: RefreshScope = null; // null | true | Set<branch name>
  // workspace + repo scope -> its current automatic load. Switching away and back
  // while a request is still running should join it, not start another scan.
  _workspaceLoads = new Map<string, Promise<unknown>>();
  _headPending = new Set<string>(); // branchKeys a head-ref PR lookup is asking right now
  _mbAsked = new Set<string>(); // "github#number"s whose mergebot state was asked this session
  _hydrated: Promise<void> = Promise.resolve();
  // grouped, sorted view model — recomputed only when its inputs change
  groups = computed((): CodeGroups => this._groups());

  setup(): void {
    this._hydrated = this._hydrate();
  }

  // hydrate the store from the cache once, so a reload doesn't flash empty until
  // the fetches land: the branches (local git, uncached server-side) and the
  // mergebot states. The cached branch snapshots carry an old stamp, so a fresh
  // fetch's later `at` wins even if it lands first; loadMergebot waits for this.
  async _hydrate(): Promise<void> {
    const [branches, mergebot] = await Promise.all([
      cacheGet<BranchCache>(PRS_CACHE_KEY),
      cacheGet<MergebotCache>(MERGEBOT_CACHE_KEY),
    ]);
    if (branches?.at && branches.branchRepos) {
      // the cache holds the store's own rows (camelCase pushGithub), mergeRepoStatus
      // reads the wire shape (push_github)
      const repos = branches.branchRepos.map((r) => ({ ...r, push_github: r.pushGithub }));
      this.store.mergeRepoStatus(repos, branches.at, { authoritative: false });
      this._branchCacheAt = branches.at;
      if (!this.at()) this.at.set(branches.at);
    }
    if (mergebot) {
      this.store.mergeMergebot(mergebot.states, mergebot.details, mergebot.forwardPorts);
    }
  }

  // keep the cached branch snapshot in step with the store; `at` stamps a fresh
  // full fetch, otherwise only an existing snapshot is updated
  _saveBranches(at = this._branchCacheAt): void {
    if (!at) return;
    this._branchCacheAt = at;
    cachePut(PRS_CACHE_KEY, { at, branchRepos: this.store.repoStatusList() });
  }

  // mergebot state for the given PRs. Only fetch what we don't already hold, or
  // only hold from the cache and haven't re-asked this session (a merged PR's is
  // final once its forward-port chain is: kept as cached), and isn't already in
  // flight — that dedup is what stops
  // the screens' load effects (which re-run when the signal updates) from looping.
  // An armed one-shot refresh widens the batch to the given PRs in scope (held ones
  // included) and asks the server to re-scrape; the held badges stay visible and
  // update in place.
  async loadMergebot(prs: PrRef[]): Promise<void> {
    await this._hydrated;
    const refresh = this._mbRefresh;
    const inScope = (k: string) => refresh === true || (refresh instanceof Set && refresh.has(k));
    const have = this.mergebot();
    const forwardPorts = this.mbForwardPorts();
    const todo = prs.filter((p) => {
      const k = `${p.github}#${p.number}`;
      if (this.store.mbPending.has(k)) return false;
      if (inScope(k) || !(k in have) || !(k in forwardPorts)) return true;
      if (this._mbAsked.has(k)) return false;
      return have[k] !== "merged" || !forwardPortsSettled(forwardPorts[k], p.github);
    });
    if (!todo.length) return;
    this._mbRefresh = null; // consumed by this batch — dedup resumes when it lands
    const keys = todo.map((p) => `${p.github}#${p.number}`);
    keys.forEach((k) => this.store.mbPending.add(k));
    try {
      const res = await postJSON<{
        states?: Record<string, string>;
        details?: Record<string, string | null>;
        forward_ports?: Record<string, ForwardPortRow[]>;
      }>("/api/mergebot", { prs: todo, refresh: keys.some(inScope) });
      // don't pin blanks: a state the scrape couldn't produce (fresh PR not yet
      // indexed, transient mergebot failure) must stay re-askable — a stored ""
      // satisfies the `k in have` dedup forever and permanently blanks the badge
      // for the session (the server likewise doesn't cache 404/transient blanks)
      const states = Object.fromEntries(Object.entries(res.states || {}).filter(([, v]) => v));
      const details = Object.fromEntries(
        Object.entries(res.details || {}).filter(([k]) => k in states),
      );
      // During a hot frontend reload an already-running older Goo backend may not
      // expose forward_ports yet. Mark those states as hydrated-with-no-rows so the
      // effect does not repeatedly call that old endpoint until Goo is restarted.
      const rawForwardPorts =
        res.forward_ports ?? Object.fromEntries(Object.keys(states).map((k) => [k, []]));
      const forwardPorts = Object.fromEntries(
        Object.entries(rawForwardPorts).filter(([k]) => k in states),
      );
      this.store.mergeMergebot(states, details, forwardPorts);
      cachePut(MERGEBOT_CACHE_KEY, {
        states: this.mergebot(),
        details: this.mbDetails(),
        forwardPorts: this.mbForwardPorts(),
      });
    } catch {
      /* leave states blank (or as cached) on failure */
    } finally {
      keys.forEach((k) => {
        this.store.mbPending.delete(k);
        this._mbAsked.add(k);
      });
    }
  }

  // runbot status for the given branches — same dedup + one-shot refresh as
  // loadMergebot
  async loadRunbot(branches: string[]): Promise<void> {
    const refresh = this._rbRefresh;
    const inScope = (b: string) => refresh === true || (refresh instanceof Set && refresh.has(b));
    const have = this.runbot();
    const todo = branches.filter(
      (b) => (inScope(b) || !(b in have)) && !this.store.rbPending.has(b),
    );
    if (!todo.length) return;
    this._rbRefresh = null; // consumed by this batch
    todo.forEach((b) => this.store.rbPending.add(b));
    try {
      const res = await postJSON<{ states: Record<string, RunbotBranchStatus> }>("/api/runbot", {
        branches: todo,
        refresh: todo.some(inScope),
      });
      this.store.mergeRunbot(res.states);
    } catch {
      /* leave status blank on failure */
    } finally {
      todo.forEach((b) => this.store.rbPending.delete(b));
    }
  }

  // widen a one-shot refresh scope with another: `true` (everything) absorbs
  // sets, sets union — an armed scope is never narrowed by a later, smaller one
  _widenScope(cur: RefreshScope, next: RefreshScope): RefreshScope {
    if (cur === true || next === true) return true;
    if (!cur || !next) return cur || next;
    return new Set([...cur, ...next]);
  }

  // force-refresh the given runbot branches + mergebot PRs: arms the one-shot
  // scopes so both loaders re-ask exactly those keys (server cache bypassed) and
  // update the held records in place — the badges stay visible throughout. Resolves
  // when both re-scrapes have landed (drives the list's refresh spinner).
  async refreshStatuses(
    branches: string[] | null | undefined,
    prs: PrRef[] | null | undefined,
  ): Promise<void> {
    this._rbRefresh = this._widenScope(this._rbRefresh, new Set(branches || []));
    this._mbRefresh = this._widenScope(
      this._mbRefresh,
      new Set((prs || []).map((p) => `${p.github}#${p.number}`)),
    );
    await Promise.all([this.loadRunbot(branches || []), this.loadMergebot(prs || [])]);
  }

  reposWithGithub() {
    return this.config.config.repos.map((r) => ({
      ...r,
      github: r.github ?? DEFAULT_CONFIG.repos.find((d) => d.id === r.id)?.github,
    }));
  }

  // a repo added for convenience but outside the odoo CI ecosystem (e.g. odoo/owl):
  // flagged `external` in config, so we skip its mergebot + runbot scrapes (they'd
  // only 404 — those services don't index it). Keyed by the github slug PRs carry.
  isExternalRepo(github: string): boolean {
    return !!github && !!this.config.config.repos.find((r) => r.github === github)?.external;
  }

  // Branches come from local git (fast, volatile) and PRs/runbot/mergebot are now
  // cached server-side, so we simply request everything and let the backend decide
  // freshness. `force` (the manual Refresh) passes refresh:true to bypass the cache.
  // `prRepoIds` / `branchRepoIds` (Sets) narrow the PR / branch fetches to those repo
  // ids — a screen often only shows a subset of the repos, so there's
  // no point reading the rest: PR fetches hit GitHub, and each branch read is ~8 git
  // subprocesses. null = every repo (the Branches/PRs tabs, which show all).
  // `statusScope` ({branches: Set, prs: Set}) narrows a forced load's runbot/mergebot
  // re-scrape the same way; null = re-ask everything (the full-list refreshers).
  // `headKeys` (branchKey Set) narrows the head-ref PR lookup to those branches — a
  // screen showing only some branches (the Workspaces screen: its workspaces'
  // checkouts) needn't ask GitHub about every other local branch; null = every one.
  async load(
    force = false,
    prRepoIds: Set<string> | null = null,
    branchRepoIds: Set<string> | null = null,
    statusScope: StatusScope | null = null,
    headKeys: Set<string> | null = null,
  ): Promise<void> {
    this.loading.set(true);
    this.error.set("");
    // stale-while-revalidate: the held runbot/mergebot badges stay on screen; the
    // armed one-shot scopes make the next fetches re-ask them and update in place
    if (force) {
      this._rbRefresh = this._widenScope(
        this._rbRefresh,
        statusScope ? statusScope.branches : true,
      );
      this._mbRefresh = this._widenScope(this._mbRefresh, statusScope ? statusScope.prs : true);
    }
    const at = Date.now(); // request-start stamp — the freshness of these snapshots
    const repos = this.reposWithGithub();
    const branchReq = branchRepoIds ? repos.filter((r) => branchRepoIds.has(r.id)) : repos;
    const branchesP = postJSON<{ repos: RepoStatusWire[] }>("/api/code/branches", {
      repos: branchReq,
    })
      .then((b) => {
        // One merge rule: a full scan is authoritative for its scope (repos gone from
        // config are dropped); a narrowed load only merges. A targeted refresh that
        // raced this scan carries a later `at`, so mergeEntities keeps it per-repo
        // while this scan still updates every other repo — no race counter needed.
        this.store.mergeRepoStatus(b.repos, at, { authoritative: !branchRepoIds });
        return true;
      })
      .catch((e) => {
        this.error.set((e as Error).message);
        return false;
      });
    const prReq = repos.filter((r) => r.github && (!prRepoIds || prRepoIds.has(r.id)));
    const scopeIds = new Set(prReq.map((r) => r.id));
    const prsP = postJSON<{ repos: (PrRepoWire & { prs?: PullRequestWire[] })[] }>("/api/prs", {
      repos: prReq,
      refresh: force,
    })
      .then((p) => {
        // normalize each PR into the canonical shape on ingest (see models.ts)
        const normalized = p.repos.map((r) => ({ ...r, prs: (r.prs || []).map(PullRequest.from) }));
        this.store.mergePrRepos(normalized, at, scopeIds);
      })
      .catch((e) => {
        this.error.set((e as Error).message);
      });
    const [ok] = await Promise.all([branchesP, prsP]);
    this.loading.set(false);
    this.at.set(at);
    if (ok) this._saveBranches(at);
    // branches + authored PRs have landed; resolve the leftover branches (remote,
    // non-base, no authored PR) by head ref so forward-port PRs still show — in the
    // same repo scope as the branch fetch (each lookup is a `gh` call; a one-workspace
    // load must not re-ask every other repo's branches). Fire and forget — they
    // stream into the view as they resolve.
    this.loadHeadPrs(force, branchRepoIds, headKeys);
  }

  // Look up PRs by head ref for branches an authored `prs()` fetch left without one
  // — forward ports (fw-bot authored) and colleagues' PRs. Only remote, non-base
  // branches with no authored PR are asked, and only once each (null is cached as
  // "looked up, none found") unless force re-asks. `repoIds` (a Set) limits the walk
  // to those repos, `keys` (branchKey Set) to those branches; null = all. Never triggered from an effect that reads groups(),
  // so updating headPrs can't re-drive a load.
  async loadHeadPrs(
    force = false,
    repoIds: Set<string> | null = null,
    keys: Set<string> | null = null,
  ): Promise<void> {
    const prIndex: Record<string, PullRequest> = {};
    for (const repo of this.prRepos()) {
      for (const pr of repo.prs) prIndex[branchKey(repo.id, pr.branch)] = pr;
    }
    const githubByRepo = Object.fromEntries(this.reposWithGithub().map((r) => [r.id, r.github]));
    const have = this.headPrs();
    const seen = new Set();
    const pairs: { id: string; github: string; branch: string }[] = [];
    for (const repo of this.branchRepos()) {
      if (repoIds && !repoIds.has(repo.id)) continue;
      const github = githubByRepo[repo.id];
      if (!github) continue;
      for (const b of repo.branches) {
        if (!b.remote || BASE_BRANCH_RE.test(b.name)) continue;
        const key = branchKey(repo.id, b.name);
        if (keys && !keys.has(key)) continue;
        // a lookup already asking for it answers this one too (two loads racing)
        if (prIndex[key] || (!force && (key in have || this._headPending.has(key)))) continue;
        const ghKey = `${github}#${b.name}`;
        if (seen.has(ghKey)) continue;
        seen.add(ghKey);
        pairs.push({ id: repo.id, github, branch: b.name });
      }
    }
    if (!pairs.length) return;
    const pending = pairs.map((p) => branchKey(p.id, p.branch));
    pending.forEach((k) => this._headPending.add(k));
    try {
      const data = await postJSON<{
        prs?: PullRequestWire[];
        unresolved?: { github: string; branch: string }[];
      }>("/api/prs/for-branches", {
        branches: pairs.map((p) => ({ github: p.github, branch: p.branch })),
        refresh: force,
      });
      const byGhBranch: Record<string, PullRequest> = {};
      for (const raw of data.prs || [])
        byGhBranch[`${raw.github}#${raw.branch}`] = PullRequest.from(raw);
      // a failed lookup's branches stay unknown — re-askable, not "no PR"
      const unresolved = new Set((data.unresolved || []).map((u) => `${u.github}#${u.branch}`));
      const next = { ...this.headPrs() };
      for (const p of pairs) {
        if (unresolved.has(`${p.github}#${p.branch}`)) continue;
        // null marks "looked up, none found" so the dedup guard won't re-ask
        next[branchKey(p.id, p.branch)] = byGhBranch[`${p.github}#${p.branch}`] || null;
      }
      this.headPrs.set(next);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      pending.forEach((k) => this._headPending.delete(k));
    }
  }

  // The last time every piece of a workspace's code view was refreshed. A workspace
  // is only as fresh as its oldest requested repo snapshot; repos with a GitHub slug
  // need both their local branch state and PR state. Deriving this from the normalized
  // store also lets a list-wide or another screen's load satisfy the workspace cache.
  workspaceRefreshedAt(repoIds: Set<string> | string[] | null | undefined): number {
    const ids = repoIds instanceof Set ? repoIds : new Set(repoIds || []);
    if (!ids.size) return 0;
    const branches = new Map(this.branchRepos().map((r) => [r.id, r.fetchedAt || 0]));
    const prs = new Map(this.prRepos().map((r) => [r.id, r.fetchedAt || 0]));
    const githubIds = new Set(
      this.reposWithGithub()
        .filter((r) => ids.has(r.id) && r.github)
        .map((r) => r.id),
    );
    const stamps = [];
    for (const id of ids) {
      const branchAt = branches.get(id);
      if (!branchAt) return 0;
      stamps.push(branchAt);
      if (githubIds.has(id)) {
        const prAt = prs.get(id);
        if (!prAt) return 0;
        stamps.push(prAt);
      }
    }
    return Math.min(...stamps);
  }

  // Selection-driven workspace loads are cache-aware for ten minutes. Manual
  // Refresh passes force=true and always bypasses this frontend freshness guard
  // (and the backend's PR cache through load()).
  loadWorkspace(
    workspaceId: string,
    repoIds: Set<string> | string[] | null | undefined,
    force = false,
    statusScope: StatusScope | null = null,
    headKeys: Set<string> | null = null,
  ): Promise<boolean> {
    const ids = repoIds instanceof Set ? repoIds : new Set(repoIds || []);
    const refreshedAt = this.workspaceRefreshedAt(ids);
    if (!force && refreshedAt && Date.now() - refreshedAt < WORKSPACE_REFRESH_TTL) {
      // the repos are fresh, but this workspace's own branches may never have been
      // looked up by head ref (e.g. one created since the list load) — the lookup
      // itself skips what it already holds
      if (headKeys) this.loadHeadPrs(false, ids, headKeys);
      return Promise.resolve(false);
    }
    const key = `${workspaceId}:${JSON.stringify([...ids].sort())}`;
    // a key without the "wt:" prefix only ever holds this method's own request
    const pending = this._workspaceLoads.get(key) as Promise<boolean> | undefined;
    // A manual refresh made during an automatic request must still force a second
    // load after it; ordinary selection changes can simply share the pending one.
    if (pending)
      return force
        ? pending.then(() => this.loadWorkspace(workspaceId, ids, true, statusScope, headKeys))
        : pending;
    const request = this.load(force, ids, ids, statusScope, headKeys)
      .then(() => true)
      .finally(() => {
        if (this._workspaceLoads.get(key) === request) {
          this._workspaceLoads.delete(key);
        }
      });
    this._workspaceLoads.set(key, request);
    return request;
  }

  // fetch just the local branch/checkout state (no PRs, runbot or mergebot),
  // optionally scoped to a set of repo ids. For a screen that needs checkout/dirty
  // state on demand but never shows PRs — the Targets kebab. Leaves the PR/runbot/
  // mergebot signals untouched (unlike load(), which also refetches those).
  async loadBranches(branchRepoIds: Set<string> | null = null): Promise<void> {
    const repos = this.reposWithGithub();
    const req = branchRepoIds ? repos.filter((r) => branchRepoIds.has(r.id)) : repos;
    const at = Date.now();
    try {
      const b = await postJSON<{ repos: RepoStatusWire[] }>("/api/code/branches", {
        repos: req,
      });
      // merge when narrowed (a scoped load reads a single workspace's repos): must
      // not clobber the other repos' branch state that the workspaces/branches rely on
      this.store.mergeRepoStatus(b.repos, at, { authoritative: !branchRepoIds });
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  // re-read branch state for just the given repo ids (a Set) and MERGE it into the
  // current view, leaving every other repo's still-valid data in place. For ops that
  // only touch a subset of repos — a target's checkout, a (per-repo or "all") rebase
  // — so we don't re-scan every clone. Like loadBranches it leaves PR/runbot/mergebot
  // untouched: a local checkout/rebase changes the working tree, not the PRs.
  async refreshBranches(repoIds: Set<string>): Promise<void> {
    const repos = this.reposWithGithub().filter((r) => repoIds.has(r.id));
    if (!repos.length) return;
    const at = Date.now();
    try {
      const b = await postJSON<{ repos: RepoStatusWire[] }>("/api/code/branches", { repos });
      this.store.mergeRepoStatus(b.repos, at, { authoritative: false }); // only these changed
      // so a reload right after doesn't flash the pre-checkout branch
      this._saveBranches();
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  // fetch local branch/checkout state for a worktree workspace's OWN on-disk
  // repos (never the main checkout config points at). repoPaths: [{id, path}] —
  // pull/push remotes are config-level (same for a worktree's repo as for the
  // main one), so they're resolved here from groups() rather than required from
  // the caller. Stored under composite `${workspaceId}:${repoId}` keys in a
  // SEPARATE table (mergeWorktreeRepoStatus/WorktreeRepoStatus) so it never
  // touches the bare-repo-id RepoStatus rows the Branches screen and other
  // workspaces rely on. In-flight de-dup reuses _workspaceLoads (key prefixed
  // "wt:" so it can't collide with loadWorkspace's own keys).
  async loadWorktreeBranches(workspaceId: string, repoPaths: RepoPath[]): Promise<unknown> {
    if (!repoPaths.length) return;
    const key = `wt:${workspaceId}:${repoPaths
      .map((r) => r.id)
      .sort()
      .join(",")}`;
    const pending = this._workspaceLoads.get(key);
    if (pending) return pending;
    const { pullRemoteByRepo, pushRemoteByRepo } = this.groups();
    const at = Date.now();
    const request = postJSON<{ repos: RepoStatusWire[] }>("/api/code/branches", {
      repos: repoPaths.map((r) => ({
        id: `${workspaceId}:${r.id}`,
        path: r.path,
        pull_remote: pullRemoteByRepo[r.id],
        push_remote: pushRemoteByRepo[r.id],
      })),
    })
      .then((b) => this.store.mergeWorktreeRepoStatus(b.repos, at))
      .catch((e) => this.error.set((e as Error).message))
      .finally(() => {
        if (this._workspaceLoads.get(key) === request) this._workspaceLoads.delete(key);
      });
    this._workspaceLoads.set(key, request);
    return request;
  }

  // after a mutation at a worktree workspace's own path, refresh ITS composite
  // row instead of the main checkout's — shared by checkout/rebase/commit/
  // wipCommit/amendCommit/discard/push below.
  _refreshRepo(
    repo: string,
    path: string,
    workspaceId: string,
    ids: Set<string> | null = null,
  ): Promise<unknown> {
    if (workspaceId) return this.loadWorktreeBranches(workspaceId, [{ id: repo, path }]);
    return this.refreshBranches(ids || new Set([repo]));
  }

  _groups(): CodeGroups {
    const repos = this.reposWithGithub();
    const githubByRepo = Object.fromEntries(repos.map((r) => [r.id, r.github]));
    const pathByRepo = Object.fromEntries(repos.map((r) => [r.id, r.path]));
    const pullRemoteByRepo = Object.fromEntries(repos.map((r) => [r.id, r.pull_remote]));
    const pushRemoteByRepo = Object.fromEntries(repos.map((r) => [r.id, r.push_remote]));
    // the push remote's actual resolved fork ("owner/repo"), from live git state
    // (see GitService.branches / RepoStatus) — not to be confused with
    // pushRemoteByRepo above, which is just the configured git remote *name*
    const pushGithubByRepo = Object.fromEntries(
      this.branchRepos().map((r) => [r.id, r.pushGithub || null]),
    );
    // a branch can carry more than one authored PR (e.g. a closed one followed by
    // a fresh one on the same head ref) — collect every PR per branch key, then
    // derive prIndex as the PRINCIPAL one (open — there can be only one — else the
    // most recently updated) so every existing "single PR" action/badge site keeps
    // working unchanged. prsIndex exposes the full list for display.
    const prsByBranch: Record<string, PullRequest[]> = {};
    for (const repo of this.prRepos()) {
      for (const pr of repo.prs) {
        const key = branchKey(repo.id, pr.branch);
        (prsByBranch[key] ??= []).push(pr);
      }
    }
    // supplement with head-ref lookups, but never shadow an authored PR
    const headPrs = this.headPrs();
    for (const [key, pr] of Object.entries(headPrs)) {
      if (pr && !prsByBranch[key]) prsByBranch[key] = [pr];
    }
    const prIndex: Record<string, PullRequest> = {};
    const prsIndex: Record<string, PullRequest[]> = {};
    for (const [key, list] of Object.entries(prsByBranch)) {
      const sorted = list
        .slice()
        .sort(
          (a, b) =>
            Number(b.state === "open") - Number(a.state === "open") ||
            (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
        );
      prsIndex[key] = sorted;
      prIndex[key] = sorted[0];
    }
    const map = new Map<string, BranchGroupRow[]>();
    for (const repo of this.branchRepos()) {
      for (const b of repo.branches) {
        if (!map.has(b.name)) map.set(b.name, []);
        map.get(b.name)!.push({
          repo: repo.id,
          date: b.date,
          remote: b.remote,
          checkedOut: b.name === repo.current,
        });
      }
    }
    return {
      githubByRepo,
      pathByRepo,
      pullRemoteByRepo,
      pushRemoteByRepo,
      pushGithubByRepo,
      prIndex,
      prsIndex,
      errors: this.prRepos().filter((r) => r.error),
      list: [...map.entries()]
        .map(([branch, rows]) => {
          let activity = 0;
          for (const r of rows) {
            activity = Math.max(activity, Date.parse(r.date) || 0);
            const pr = prIndex[`${r.repo}:${branch}`];
            if (pr) activity = Math.max(activity, Date.parse(pr.updatedAt) || 0);
          }
          return {
            branch,
            rows,
            activity,
            base: BASE_BRANCH_RE.test(branch),
          };
        })
        .sort((a, b) => Number(a.base) - Number(b.base) || b.activity - a.activity),
    };
  }

  // GitHub / mergebot URL helpers. The logic lives on the Repository model (via the
  // shared repoUrls builders); these resolve the repo by slug and delegate, falling
  // back to the bare-slug builder for a PR from a repo that isn't in config.
  // `repoId` resolves the push remote's actual fork (see pushGithubByRepo) — without
  // it (or before that repo's first branches() read completes) these fall back to
  // repoUrls' own hardcoded-org guess.
  prCreateUrl(repoId: string, github: string, branch: string): string {
    const pushSlug = this.groups().pushGithubByRepo[repoId];
    return (
      this.config.repoByGithub(github)?.compareUrl(branch, pushSlug) ??
      repoUrls.compare(github, branch, pushSlug)
    );
  }

  forkBranchUrl(repoId: string, github: string, branch: string): string {
    const pushSlug = this.groups().pushGithubByRepo[repoId];
    return (
      this.config.repoByGithub(github)?.forkBranchUrl(branch, pushSlug) ??
      repoUrls.fork(github, branch, pushSlug)
    );
  }

  remoteBranchUrl(repoId: string, github: string, branch: string): string {
    const pushSlug = this.groups().pushGithubByRepo[repoId];
    return (
      this.config.repoByGithub(github)?.remoteBranchUrl(branch, pushSlug) ??
      repoUrls.remote(github, branch, pushSlug)
    );
  }

  mergebotUrl(github: string, number: number): string {
    return (
      this.config.repoByGithub(github)?.mergebotUrl(number) ?? repoUrls.mergebot(github, number)
    );
  }

  pullRequestUrl(github: string, number: number): string {
    return (
      this.config.repoByGithub(github)?.pullRequestUrl(number) ??
      repoUrls.pullRequest(github, number)
    );
  }

  // post "@robodoo r+" on a PR, then refresh its mergebot status
  async postRPlus(github: string, number: number): Promise<boolean> {
    this.eventLog.add(`posting @robodoo r+ on PR #${number} (${github})`);
    try {
      await postJSON("/api/prs/r-plus", { repo: github, number });
      this.eventLog.add(`posted @robodoo r+ on PR #${number} (${github})`);
      // re-scrape the PR's mergebot state + forward ports, so its badge shows the r+
      await this.refreshStatuses(null, [{ github, number }]);
      return true;
    } catch (e) {
      this.eventLog.add(
        `posting r+ failed: ${github}#${number} — ${(e as Error).message}`,
        "",
        "error",
      );
      this.dialogs.error("Post r+ failed", (e as Error).message);
      return false;
    }
  }

  // the configured remotes for the repo at <path> (never blank — REPO_FIELDS normalizes)
  _pullRemote(path: string): string {
    return this.config.config.repos.find((r) => r.path === path)?.pull_remote || "origin";
  }

  _pushRemote(path: string): string {
    return this.config.config.repos.find((r) => r.path === path)?.push_remote || "dev";
  }

  async remoteExists(path: string, branch: string): Promise<boolean> {
    const res = await postJSON<{ exists: boolean }>("/api/code/branch/remote", {
      path,
      branch,
      push_remote: this._pushRemote(path),
    });
    return res.exists;
  }

  // last commits on a branch (ref; defaults to the repo's current branch). `base`
  // (the branch's own base, e.g. "master") + `pullRemote` make each commit carry
  // an "ahead" flag — reachable from ref but not the base branch, i.e. unique to
  // this branch and so safe to reword (see rewordCommit).
  async commits(
    path: string,
    ref = "",
    {
      base = "",
      pullRemote = "",
      count = 20,
    }: { base?: string; pullRemote?: string; count?: number } = {},
  ): Promise<Commit[]> {
    const res = await postJSON<ItemResult & { commits: Commit[] }>("/api/code/log", {
      path,
      ref,
      base,
      pull_remote: pullRemote,
      count,
    });
    if (!res.ok) throw new Error(res.error || "git log failed");
    return res.commits;
  }

  // one file's content as of a commit (<file> relative to the repo root)
  async commitFile(path: string, sha: string, file: string): Promise<string> {
    const res = await postJSON<ItemResult & { content?: string }>("/api/code/commit/file", {
      path,
      sha,
      file,
    });
    if (!res.ok) throw new Error(res.error || "git show failed");
    return res.content || "";
  }

  async commitDiff(path: string, sha: string): Promise<string> {
    const res = await postJSON<ItemResult & { diff?: string }>("/api/code/commit/diff", {
      path,
      sha,
    });
    if (!res.ok) throw new Error(res.error || "git show failed");
    return res.diff || "";
  }

  // the full message (subject + body) of a single commit — ref defaults to HEAD.
  // Checkout rows only ever carry the subject line (branches()/log's summaries never
  // fetch the body up front, since most commits are never opened for editing) — this
  // is the on-demand fetch for the edit/amend dialogs' prefill, so a multi-line
  // message isn't silently truncated to its first line. "" if the commit isn't found.
  async commitMessage(path: string, ref = ""): Promise<string> {
    const [head] = await this.commits(path, ref);
    if (!head) return "";
    return head.body ? `${head.subject}\n\n${head.body}` : head.subject;
  }

  // run one git/GitHub mutation under the busy flag, reporting a failure in a dialog
  // (each caller refreshes just what it changed)
  async _mutate(label: string, fn: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    try {
      await fn();
    } catch (e) {
      this.dialogs.error(`${label} failed`, (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // checkout the given {repo, path, branch} in each repo, then re-read branch state
  // for just those repos. A checkout only changes their local working tree, so we
  // refresh only them (merging into the view) and leave every other repo alone —
  // and PRs (keyed by head branch), runbot (by branch) and mergebot (by PR) are
  // unaffected, so we keep those from the cache (the screens lazily fill any new).
  async checkout(repos: RepoBranch[], workspaceId = ""): Promise<void> {
    const ids = [...new Set(repos.map((r) => r.repo).filter(Boolean))];
    this.busy.set(true);
    this._beginWork(ids);
    try {
      const res = await postJSON<{ results?: (ItemResult & { branch: string })[] }>(
        "/api/code/checkout",
        { repos },
      );
      const failed = (res.results || []).filter((r) => !r.ok);
      if (failed.length)
        this.dialogs.error(
          "Checkout failed",
          failed.map((r) => `${r.branch}: ${r.error}`).join("\n"),
        );
      if (ids.length) {
        await (workspaceId
          ? this.loadWorktreeBranches(
              workspaceId,
              repos.map((r) => ({ id: r.repo, path: r.path })),
            )
          : this.refreshBranches(new Set(ids)));
      } else if (!workspaceId) {
        await this.load(false);
      }
    } catch (e) {
      this.dialogs.error("Checkout failed", (e as Error).message);
    } finally {
      this._endWork(ids);
      this.busy.set(false);
    }
  }

  // fetch each repo's base branch from its canonical repo and rebase onto it, then
  // re-read branch state for just those repos. A rebase changes only their local
  // commits (head sha, ahead/behind, pushed-state), so we refresh only them; the PR
  // list / runbot / mergebot reflect the pushed branch, which a local rebase hasn't
  // touched, so we leave those as-is rather than re-querying everything.
  async rebase(repos: RebaseRepo[], workspaceId = ""): Promise<void> {
    const ids = [...new Set(repos.map((r) => r.repo).filter(Boolean))];
    const { pullRemoteByRepo } = this.groups();
    repos = repos.map((r) => ({ ...r, pull_remote: pullRemoteByRepo[r.repo] }));
    this.busy.set(true);
    this._beginWork(ids);
    // the backend logs each repo's fetch then rebase phase as it happens (via SSE
    // events), so there's nothing to pre-log here
    try {
      const res = await postJSON<{ results?: (ItemResult & { repo: string })[] }>(
        "/api/code/rebase",
        { repos },
      );
      const failed = (res.results || []).filter((r) => !r.ok);
      if (failed.length) {
        for (const f of failed)
          this.eventLog.add(`fetch & rebase failed: ${f.repo} — ${f.error}`, "", "error");
        this.dialogs.error(
          "Fetch & rebase failed",
          failed.map((r) => `${r.repo}: ${r.error}`).join("\n"),
        );
      }
      if (ids.length) {
        await (workspaceId
          ? this.loadWorktreeBranches(
              workspaceId,
              repos.map((r) => ({ id: r.repo, path: r.path })),
            )
          : this.refreshBranches(new Set(ids)));
      } else if (!workspaceId) {
        await this.load(true);
      }
    } catch (e) {
      this.eventLog.add(`fetch & rebase failed: ${(e as Error).message}`, "", "error");
      this.dialogs.error("Fetch & rebase failed", (e as Error).message);
    } finally {
      this._endWork(ids);
      this.busy.set(false);
    }
  }

  // drop a branch from the view + cache without a server round-trip — a full
  // reload would re-fetch every branch's runbot badge, which is pointless here
  _dropBranch(repo: string, branch: string): void {
    this.store.dropBranch(repo, branch);
    this._saveBranches();
  }

  async deleteBranch(
    branch: string,
    repo: string,
    path: string,
    deleteRemote = false,
  ): Promise<void> {
    const scope = deleteRemote ? `locally and on the ${this._pushRemote(path)} remote` : "locally";
    const ok = await this.dialogs.open({
      title: `Force-delete branch "${branch}" in ${repo}?`,
      message: `This deletes the branch ${scope}. This cannot be undone.`,
      okLabel: "Delete branch",
    });
    if (!ok) return;
    return this.deleteBranchNoConfirm(branch, repo, path, deleteRemote);
  }

  // delete a branch without prompting — the caller has already confirmed (e.g.
  // a single confirmation dialog covering several branches / PRs at once)
  deleteBranchNoConfirm(
    branch: string,
    repo: string,
    path: string,
    deleteRemote = false,
  ): Promise<void> {
    return this._mutate("Delete", async () => {
      this.eventLog.add(`deleting branch ${branch} (${repo})`);
      const res = await postJSON<{ remote_error?: string }>("/api/code/branches/delete", {
        path,
        branch,
        delete_remote: deleteRemote,
        push_remote: this._pushRemote(path),
      });
      if (res.remote_error)
        this.dialogs.error(
          "Remote branch not deleted",
          `The local branch was deleted, but the remote branch could not be removed:\n\n${res.remote_error}`,
        );
      this._dropBranch(repo, branch);
    });
  }

  // delete the local branch of a PR that is no longer followed, without prompting:
  // the backend keeps it if it's checked out or has commits that aren't on the PR
  async deletePrBranch(
    branch: string,
    repo: string,
    path: string,
    pr: { github: string; number: number },
  ): Promise<void> {
    const label = `local branch ${branch} (${repo})`;
    try {
      const { github, number } = pr;
      const res = await postJSON<{ deleted: boolean; kept: string | null }>(
        "/api/code/branches/delete-pr",
        { path, branch, github, number },
      );
      if (res.kept) this.eventLog.add(`kept ${label}: ${res.kept}`);
      if (!res.deleted) return;
      this.eventLog.add(`deleted ${label}`);
      this._dropBranch(repo, branch);
    } catch (e) {
      this.eventLog.add(`kept ${label}: ${errorMessage(e)}`);
    }
  }

  // create one or more branches in parallel (each at its own start point) without
  // checking any out, then re-read branch state for just the affected repos. Creating
  // a local branch never touches PRs/runbot/mergebot, so we skip that whole refresh
  // (the slow part) and never run the per-branch creates back-to-back.
  // specs: [{ path, name, startPoint, freshStart? }]. freshStart asks the backend
  // to prefer a freshly fetched canonical-remote branch over the local start point.
  // per-repo in-flight bookkeeping for the slow git operations (counted, so
  // overlapping operations on one repo keep the flag up until the last one ends)
  _beginWork(ids: string[]): void {
    const w = { ...this.working() };
    for (const id of ids) w[id] = (w[id] || 0) + 1;
    this.working.set(w);
  }

  _endWork(ids: string[]): void {
    const w = { ...this.working() };
    for (const id of ids) {
      if ((w[id] = (w[id] || 1) - 1) <= 0) delete w[id];
    }
    this.working.set(w);
  }

  // is a slow git operation (branch create/fetch, checkout, rebase) running for
  // this repo in this session?
  repoWorking(id: string): boolean {
    return !!this.working()[id];
  }

  async createBranches(specs: BranchCreateSpec[] | null | undefined): Promise<void> {
    const repoByPath = new Map(this.config.config.repos.map((r) => [r.path, r]));
    const branches = (specs || [])
      .filter((s) => s.path && s.name && repoByPath.has(s.path))
      .map((s) => {
        const repo = repoByPath.get(s.path)!; // filtered on repoByPath.has above
        return {
          path: s.path,
          name: s.name,
          start_point: s.startPoint,
          fresh_start: !!s.freshStart,
          pull_remote: repo.pull_remote,
          repo: repo.id,
        };
      });
    if (!branches.length) return;
    const ids = [...new Set(branches.map((b) => b.repo))];
    this.busy.set(true);
    this._beginWork(ids);
    try {
      for (const b of branches) {
        const repo = repoByPath.get(b.path);
        this.eventLog.add(`creating branch ${b.name}${repo ? ` (${repo.id})` : ""}`);
      }
      const res = await postJSON<{ results?: (ItemResult & { name: string })[] }>(
        "/api/code/branches/create",
        { branches },
      );
      const failed = (res.results || []).filter((r) => !r.ok);
      if (failed.length)
        this.dialogs.error(
          "Create branch failed",
          failed.map((r) => `${r.name}: ${r.error}`).join("\n"),
        );
      await this.refreshBranches(new Set(ids));
    } catch (e) {
      this.dialogs.error("Create branch failed", (e as Error).message);
    } finally {
      this._endWork(ids);
      this.busy.set(false);
    }
  }

  // create a single branch at <startPoint> without checking it out
  createBranch(path: string, name: string, startPoint: string): Promise<void> {
    return this.createBranches([{ path, name, startPoint }]);
  }

  // optimistically mark a PR closed in the view, no reload (which would re-fetch
  // everything just to flip one PR's state). The server already invalidated its PR
  // cache in close_pr, so the next load reflects it too.
  _closePrLocally(github: string, number: number): void {
    this.store.closePr(github, number);
  }

  async closePr(github: string, number: number): Promise<void> {
    const ok = await this.dialogs.open({
      title: `Close PR #${number} in ${github}?`,
      okLabel: "Close PR",
    });
    if (!ok) return;
    return this.closePrNoConfirm(github, number);
  }

  // mark a draft PR ready for review (`gh pr ready`). Optimistically flips the
  // local record's draft flag on success — no full reload for one field.
  readyPr(github: string, number: number): Promise<void> {
    return this._mutate("Set PR to ready", async () => {
      this.eventLog.add(`marking PR #${number} ready for review (${github})`);
      await postJSON("/api/prs/ready", { repo: github, number });
      this.store.readyPr(github, number);
    });
  }

  // close a PR without prompting — caller has already confirmed
  closePrNoConfirm(github: string, number: number): Promise<void> {
    return this._mutate("Close PR", async () => {
      this.eventLog.add(`closing PR #${number} (${github})`);
      await postJSON("/api/prs/close", { repo: github, number });
      this._closePrLocally(github, number);
    });
  }

  // commit / discard the working tree. On failure the event log records the
  // failure and the error is surfaced in a (scrollable) dialog — opened by the
  // plugin itself via the DialogPlugin, no component involvement needed.
  // open a repo's working directory in the configured editor (default "code");
  // no git mutation, so no busy/reload — just fire the launch (only failures log)
  openEditor(path: string, repo: string): Promise<void> {
    return this.openEditorPaths([path], repo);
  }

  // open one or more repo folders in the configured editor — passing several dirs
  // opens them in a single window (`code repo1 repo2`). `label` names them in logs.
  async openEditorPaths(paths: string[], label: string): Promise<void> {
    const editor = (this.config.config.editor || "code").trim();
    try {
      await postJSON("/api/open-editor", { editor, paths });
    } catch (e) {
      this.eventLog.add(`open with editor failed (${label}): ${(e as Error).message}`, "", "error");
      this.dialogs.error("Could not open the editor", (e as Error).message);
    }
  }

  async wipCommit(path: string, repo: string, workspaceId = ""): Promise<void> {
    this.busy.set(true);
    try {
      this.eventLog.add(`WIP commit (${repo})`);
      await postJSON("/api/code/wip-commit", { path });
      // a WIP commit is local-only (not pushed) — refresh this repo's branch state
      // (dirty flag, ahead count, synced state) and leave PRs/runbot/mergebot as-is
      await this._refreshRepo(repo, path, workspaceId);
    } catch (e) {
      this.eventLog.add(`WIP commit failed (${repo})`);
      this.dialogs.error("WIP commit failed", (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // stage all changes and commit with a user-supplied message (see
  // dialogs.ts's editCommitMessage — the "Commit" menu action's caller)
  async commit(path: string, repo: string, message: string, workspaceId = ""): Promise<void> {
    this.busy.set(true);
    try {
      this.eventLog.add(`commit (${repo})`);
      await postJSON("/api/code/commit", { path, message });
      await this._refreshRepo(repo, path, workspaceId);
    } catch (e) {
      this.eventLog.add(`commit failed (${repo})`);
      this.dialogs.error("Commit failed", (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // stage all changes and fold them into the HEAD commit with a (possibly
  // edited) message — git commit --amend (see dialogs.ts's editCommitMessage —
  // the "Amend commit" menu action's caller)
  async amendCommit(path: string, repo: string, message: string, workspaceId = ""): Promise<void> {
    this.busy.set(true);
    try {
      this.eventLog.add(`amend commit (${repo})`);
      await postJSON("/api/code/amend", { path, message });
      await this._refreshRepo(repo, path, workspaceId);
    } catch (e) {
      this.eventLog.add(`amend commit failed (${repo})`);
      this.dialogs.error("Amend commit failed", (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // rewrite an existing commit's message (CommitsDialog's edit affordance —
  // only ever offered for commits already flagged "ahead" of the base branch,
  // and the backend re-checks that itself before touching anything). Throws on
  // failure — the caller (CommitsDialog) owns showing that error, since it needs
  // to keep its own dialog open rather than this cutting straight to a generic one.
  async rewordCommit(
    path: string,
    sha: string,
    message: string,
    { base = "", pullRemote = "" }: { base?: string; pullRemote?: string } = {},
  ): Promise<void> {
    const res = await postJSON<ItemResult>("/api/code/reword", {
      path,
      sha,
      message,
      base,
      pull_remote: pullRemote,
    });
    if (!res.ok) throw new Error(res.error || "git reword failed");
  }

  // reorder and/or squash this branch's own ("ahead") commits (the workspace
  // history view's drag-to-reorder + squash affordance). plan: the desired
  // final order, oldest-first, [{sha, squash, drop, message?}] — squash folds a
  // commit into whichever entry precedes it, drop removes it, and message replaces
  // a picked commit's full message. The backend re-validates the plan covers
  // exactly the commits ahead of <base> before touching anything. Throws on
  // failure — same convention as rewordCommit, the caller keeps its own error
  // UI open. The thrown Error's `inProgress` flag distinguishes a conflict
  // (the rebase was left mid-flight — the caller should offer abortRebase or a
  // terminal) from every earlier validation failure (nothing was touched).
  // postJSON already throws on the backend's non-2xx failure reply, so the
  // flag has to be read off that thrown error's attached `.data`, not a
  // `res.ok` check here.
  async rewriteHistory(
    path: string,
    base: string,
    plan: RebasePlanStep[],
    pullRemote = "",
  ): Promise<void> {
    try {
      await postJSON("/api/code/rebase-plan", { path, base, plan, pull_remote: pullRemote });
    } catch (e) {
      const err = e as RewriteHistoryError; // see the catch note at the top
      err.inProgress = !!(err.data as { in_progress?: boolean } | undefined)?.in_progress;
      throw err;
    }
  }

  // abort an in-progress rebase left by a conflicted rewriteHistory, restoring
  // the branch to its pre-rebase state. Throws on failure.
  async abortRebase(path: string): Promise<void> {
    const res = await postJSON<ItemResult>("/api/code/rebase-abort", { path });
    if (!res.ok) throw new Error(res.error || "git rebase --abort failed");
  }

  // whether <path> already has a rebase left mid-flight — checked fresh on
  // every history view load (not just right after applying a plan), so a
  // stuck rebase from a previous session is never silently invisible. Throws
  // on failure (the caller falls back to treating it as unknown/not stuck).
  async rebaseStatus(path: string): Promise<boolean> {
    const res = await postJSON<ItemResult & { in_progress?: boolean }>("/api/code/rebase-status", {
      path,
    });
    if (!res.ok) throw new Error(res.error || "couldn't check rebase status");
    return !!res.in_progress;
  }

  async discard(path: string, repo: string, workspaceId = ""): Promise<void> {
    const ok = await this.dialogs.open({
      title: `Discard changes in ${repo}?`,
      message:
        "This permanently removes all uncommitted changes, including untracked files. This cannot be undone.",
      okLabel: "Discard changes",
    });
    if (!ok) return;
    this.busy.set(true);
    try {
      this.eventLog.add(`discarding changes (${repo})`);
      await postJSON("/api/code/discard", { path });
      // discard only touches the working tree — refresh this repo's local branch
      // state (clears its dirty flag) and leave PRs/runbot/mergebot as-is
      await this._refreshRepo(repo, path, workspaceId);
    } catch (e) {
      this.eventLog.add(`discard failed (${repo})`);
      this.dialogs.error("Discard changes failed", (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // push a branch to the dev remote without prompting — caller has confirmed
  // (via the app modal) before calling. `repo` is the config repo id (not
  // derived from `path` — a worktree's path never matches any configured repo
  // path, and defaulting its push_remote to a hardcoded "dev" would silently
  // push to the wrong remote).
  pushBranchNoConfirm(
    path: string,
    branch: string,
    repo: string,
    reload = true,
    force = false,
    workspaceId = "",
  ): Promise<void> {
    const repoCfg = this.config.config.repos.find((r) => r.id === repo);
    return this._mutate(force ? "Force push" : "Push", async () => {
      const verb = force ? "force-pushing" : "pushing";
      this.eventLog.add(`${verb} ${branch}${repo ? ` (${repo})` : ""} to GitHub`);
      await postJSON("/api/code/branch/push", {
        path,
        branch,
        force,
        push_remote: repoCfg?.push_remote || "dev",
      });
      // a push only flips this repo's remote-tracking/synced state — refresh just
      // that branch row, not every repo's PRs/runbot/mergebot
      if (reload && repo) await this._refreshRepo(repo, path, workspaceId);
    });
  }
}
