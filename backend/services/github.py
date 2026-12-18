"""GitHub PRs + CI rollups, fetched via the `gh` CLI."""

import json
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from typing import Any

from ..cache import TTLCache
from ..models import CiCheck, CiRollup, PullRequest
from .git import parse_github_slug

# ─────────────────────────── GitHub PRs (via the `gh` CLI) ───────────────────


def _ci_state(raw: str | None) -> str:
    """Normalize a GitHub status/check state to success | failure | pending | ""."""
    s = (raw or "").lower()
    if s == "success":
        return "success"
    if s in (
        "failure",
        "error",
        "timed_out",
        "cancelled",
        "action_required",
        "stale",
        "startup_failure",
    ):
        return "failure"
    if s in ("pending", "expected", "queued", "in_progress", "waiting", "requested"):
        return "pending"
    return ""


def _ci_rollup(rollup: list[dict[str, Any]] | None) -> CiRollup:
    """Compress a PR's statusCheckRollup into a CiRollup {overall, runbot, checks}.

    `checks` is [CiCheck(context, state, url)] (state normalized via _ci_state);
    `runbot` is the ci/runbot context's state; `overall` is failure if any check
    failed, else pending if any is still pending, else success if all passed (else
    ""). Handles both StatusContext (.context/.state, what Odoo's CI posts) and
    CheckRun (.name/.status/.conclusion)."""
    checks = []
    for c in rollup or []:
        context = c.get("context") or c.get("name") or ""
        if not context:
            continue
        raw = c.get("state") or c.get("conclusion") or c.get("status") or ""
        checks.append(
            CiCheck(
                context=context,
                state=_ci_state(raw),
                url=c.get("targetUrl") or c.get("detailsUrl") or "",
            )
        )
    checks.sort(key=lambda c: c.context)
    states = {c.state for c in checks}
    if "failure" in states:
        overall = "failure"
    elif "pending" in states:
        overall = "pending"
    elif states == {"success"}:
        overall = "success"
    else:
        overall = ""
    runbot = next((c.state for c in checks if c.context == "ci/runbot"), "")
    return CiRollup(overall=overall, runbot=runbot, checks=checks)


# branches asked per GraphQL query — well under GitHub's node limits even with
# every PR's last-commit checks (10 PRs × 100 checks each)
_HEADS_PER_QUERY = 50

# what a head-ref lookup reads of each PR: the PullRequest fields, plus the last
# commit's checks (CheckRun / StatusContext — the keys _ci_rollup reads)
_PR_FRAGMENT = (
    "fragment pr on PullRequest { number title body url state isDraft headRefName "
    "baseRefName headRepository { name } headRepositoryOwner { login } "
    "createdAt updatedAt commits(last: 1) { nodes { commit { statusCheckRollup { "
    "contexts(first: 100) { nodes { ... on CheckRun { name status conclusion detailsUrl } "
    "... on StatusContext { context state targetUrl } } } } } } } }"
)


def _head_repo(pr: dict[str, Any]) -> str:
    """The "owner/name" of the repo a PR's head branch lives in, or
    "" when gh didn't say (e.g. its fork was deleted)."""
    owner = (pr.get("headRepositoryOwner") or {}).get("login")
    name = (pr.get("headRepository") or {}).get("name")
    return f"{owner}/{name}" if owner and name else ""


def _head_pr(gh_repo: str, rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The PullRequest dict of the best of a branch's head-ref PRs (an open one is
    the live one; otherwise the most recently touched), or None when it has none."""
    if not rows:
        return None
    rows = sorted(
        rows, key=lambda pr: (pr.get("state") == "OPEN", pr.get("updatedAt", "")), reverse=True
    )
    pr = rows[0]
    commits = (pr.get("commits") or {}).get("nodes") or [{}]
    rollup = ((commits[-1].get("commit") or {}).get("statusCheckRollup") or {}).get("contexts")
    return asdict(
        PullRequest(
            github=gh_repo,
            number=pr["number"],
            title=pr.get("title", ""),
            body=pr.get("body") or "",
            url=pr.get("url", ""),
            state=(pr.get("state") or "").lower(),
            branch=pr.get("headRefName", ""),
            relation="head",
            base=pr.get("baseRefName", ""),
            head_repo=_head_repo(pr),
            draft=pr.get("isDraft", False),
            created_at=pr.get("createdAt", ""),
            updated_at=pr.get("updatedAt", ""),
            ci=_ci_rollup(((rollup or {}).get("nodes")) or []),
        )
    )


# the newest branches per repo GitHub returns for a search's longest word — the
# other words then narrow them down
_REFS_PER_REPO = 100


class _FetchFailed(Exception):
    """A gh call a review status depends on failed."""


class GitHubService:
    """The user's PRs and PR actions, via the `gh` CLI."""

    def __init__(self, io: Any, cache: TTLCache) -> None:
        self.io = io
        self.cache = cache
        self._login = None

    def prs(self, repos: list[dict[str, Any]], refresh: bool = False) -> list[dict[str, Any]]:
        """For each repo {id, github}: the user's PRs (all states). Cached per
        repo-set; pass refresh=True to bypass the cache."""
        key = tuple(sorted((r.get("id"), r.get("github")) for r in repos))
        if refresh:
            self.cache.invalidate(key)
        return self.cache.get(key, lambda: self._fetch(repos))

    def _fetch(self, repos: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # one `gh pr list` per repo, in parallel (pool.map preserves order)
        valid = [r for r in repos if r.get("id") and r.get("github")]
        if not valid:
            return []
        with ThreadPoolExecutor(max_workers=min(8, len(valid))) as pool:
            return list(pool.map(self._fetch_one, valid))

    def _fetch_one(self, repo: dict[str, Any]) -> dict[str, Any]:
        rid, gh_repo = repo["id"], repo["github"]
        entry = {"id": rid, "github": gh_repo, "prs": [], "error": None}
        self.io.log_request(f"gh pr list --repo {gh_repo} --author @me")
        try:
            r = self.io.run(
                [
                    "gh",
                    "pr",
                    "list",
                    "--repo",
                    gh_repo,
                    "--author",
                    "@me",
                    "--state",
                    "all",
                    "--limit",
                    "200",
                    "--json",
                    "number,title,body,url,state,isDraft,headRefName,baseRefName,headRepository,headRepositoryOwner,createdAt,updatedAt,statusCheckRollup",
                ],
                timeout=30,
            )
            if r.returncode != 0:
                entry["error"] = r.stderr.strip().split("\n")[0] or "gh failed"
            else:
                entry["prs"] = [
                    asdict(
                        PullRequest(
                            github=gh_repo,
                            number=pr.get("number"),
                            title=pr.get("title", ""),
                            body=pr.get("body") or "",
                            url=pr.get("url", ""),
                            state=(pr.get("state") or "").lower(),  # OPEN → open
                            branch=pr.get("headRefName", ""),
                            relation="authored",
                            base=pr.get("baseRefName", ""),
                            head_repo=_head_repo(pr),
                            draft=pr.get("isDraft", False),
                            created_at=pr.get("createdAt", ""),
                            updated_at=pr.get("updatedAt", ""),
                            ci=_ci_rollup(pr.get("statusCheckRollup")),
                        )
                    )
                    for pr in json.loads(r.stdout)
                ]
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            entry["error"] = str(e)
        except json.JSONDecodeError:
            entry["error"] = "unexpected gh output"
        return entry

    def prs_for_branches(
        self,
        pairs: list[dict[str, Any]],
        refresh: bool = False,
        unresolved: list[dict[str, str]] | None = None,
    ) -> list[dict[str, Any]]:
        """For each {github, branch}: the PR whose head is that branch, regardless
        of author, so forward-port / colleagues' PRs resolve too (the authored
        `prs()` fetch misses them). Returns a flat list of PullRequest dicts
        (`relation="head"`), one per branch that has a matching PR. Cached per
        (github, branch) — "no PR" included; refresh=True bypasses it. The branches
        the cache doesn't hold are asked together, in batched GraphQL queries.
        `unresolved`, when given, collects the {github, branch} a failed query
        couldn't answer — unknown, not "no PR"."""
        seen, uniq = set(), []
        for p in pairs:
            gh_repo, branch = p.get("github"), p.get("branch")
            if not (gh_repo and branch) or (gh_repo, branch) in seen:
                continue
            seen.add((gh_repo, branch))
            uniq.append((gh_repo, branch))
        found: dict[tuple[str, str], dict[str, Any] | None] = {}
        missing = []
        for gh_repo, branch in uniq:
            key = ("head", gh_repo, branch)
            if refresh:
                self.cache.invalidate(key)
            hit, pr = self.cache.peek(key)
            if hit:
                found[(gh_repo, branch)] = pr
            else:
                missing.append((gh_repo, branch))
        for start in range(0, len(missing), _HEADS_PER_QUERY):
            chunk = missing[start : start + _HEADS_PER_QUERY]
            fetched = self._fetch_heads(chunk)
            if fetched is None:
                # the query failed: leave these uncached, re-askable
                if unresolved is not None:
                    unresolved += [{"github": g, "branch": b} for g, b in chunk]
                continue
            for gh_repo, branch in chunk:
                pr = fetched.get((gh_repo, branch))
                self.cache.put(("head", gh_repo, branch), pr)
                found[(gh_repo, branch)] = pr
        return [pr for k in uniq if (pr := found.get(k))]

    def _fetch_heads(
        self, pairs: list[tuple[str, str]]
    ) -> dict[tuple[str, str], dict[str, Any] | None] | None:
        """The best PR whose head ref is each (github, branch) — open preferred,
        else the most recently updated — in ONE `gh api graphql` call: an aliased
        `pullRequests(headRefName:)` per branch, grouped under an aliased
        `repository` per repo. Repo and branch names travel as variables, never
        spliced into the query text. {pair: PullRequest dict or None}, or None when
        the call itself failed."""
        by_repo: dict[str, list[str]] = {}
        for gh_repo, branch in pairs:
            by_repo.setdefault(gh_repo, []).append(branch)
        decls, fields, args = [], [], []
        aliases: dict[tuple[str, str], tuple[str, str]] = {}  # pair -> (repo alias, branch alias)
        b = 0
        for r, (gh_repo, branches) in enumerate(by_repo.items()):
            owner, _, name = gh_repo.partition("/")
            decls += [f"$o{r}: String!", f"$n{r}: String!"]
            args += ["-f", f"o{r}={owner}", "-f", f"n{r}={name}"]
            heads = []
            for branch in branches:
                decls.append(f"$b{b}: String!")
                args += ["-f", f"b{b}={branch}"]
                heads.append(
                    f"b{b}: pullRequests(headRefName: $b{b}, first: 10, "
                    "states: [OPEN, CLOSED, MERGED], "
                    "orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...pr } }"
                )
                aliases[(gh_repo, branch)] = (f"r{r}", f"b{b}")
                b += 1
            fields.append(f"r{r}: repository(owner: $o{r}, name: $n{r}) {{ {' '.join(heads)} }}")
        query = f"query({', '.join(decls)}) {{ {' '.join(fields)} }} {_PR_FRAGMENT}"
        self.io.log_request(
            f"gh api graphql (PRs by head: {len(pairs)} branches in {len(by_repo)} repos)"
        )
        try:
            r = self.io.run(["gh", "api", "graphql", "-f", f"query={query}", *args], timeout=60)
            data = json.loads(r.stdout).get("data") if r.stdout else None
        except (FileNotFoundError, subprocess.TimeoutExpired, json.JSONDecodeError):
            return None
        if not isinstance(data, dict):
            return None  # an error reply with no data at all
        result: dict[tuple[str, str], dict[str, Any] | None] = {}
        for (gh_repo, branch), (ra, ba) in aliases.items():
            # a repo GitHub can't resolve comes back null: no PR there
            rows = ((data.get(ra) or {}).get(ba) or {}).get("nodes") or []
            result[(gh_repo, branch)] = _head_pr(gh_repo, rows)
        return result

    def pr_infos(self, pairs: list[dict[str, Any]], refresh: bool = False) -> list[dict[str, Any]]:
        """Full PR info (title, url, state, ci, ...) for explicit {github, number}
        pairs — e.g. a user-curated watchlist, regardless of author. Cached per
        (github, number); refresh=True bypasses it. Returns a list of PullRequest
        dicts (relation="tracked"), skipping pairs `gh` couldn't resolve."""
        uniq = self._uniq_pairs(pairs)
        if not uniq:
            return []
        if refresh:
            for gh_repo, number in uniq:
                self.cache.invalidate(("info", gh_repo, number))
        with ThreadPoolExecutor(max_workers=min(8, len(uniq))) as pool:
            results = pool.map(
                lambda gn: self.cache.get(
                    ("info", gn[0], gn[1]), lambda gn=gn: self._fetch_info(*gn)
                ),
                uniq,
            )
        return [pr for pr in results if pr]

    def _fetch_info(self, gh_repo: str, number: int) -> dict[str, Any] | None:
        """A single PR's full info by number, regardless of author. Returns a
        PullRequest dict, or None if `gh` couldn't resolve it."""
        self.io.log_request(f"gh pr view {number} --repo {gh_repo}")
        try:
            r = self.io.run(
                [
                    "gh",
                    "pr",
                    "view",
                    str(number),
                    "--repo",
                    gh_repo,
                    "--json",
                    "number,title,body,url,state,isDraft,headRefName,baseRefName,headRepository,headRepositoryOwner,createdAt,updatedAt,statusCheckRollup,mergeable",
                ],
                timeout=30,
            )
            if r.returncode != 0:
                return None
            pr = json.loads(r.stdout)
        except (FileNotFoundError, subprocess.TimeoutExpired, json.JSONDecodeError):
            return None
        return asdict(
            PullRequest(
                github=gh_repo,
                number=pr.get("number"),
                title=pr.get("title", ""),
                body=pr.get("body") or "",
                url=pr.get("url", ""),
                state=(pr.get("state") or "").lower(),
                branch=pr.get("headRefName", ""),
                relation="tracked",
                base=pr.get("baseRefName", ""),
                head_repo=_head_repo(pr),
                conflicting=pr.get("mergeable") == "CONFLICTING",
                draft=pr.get("isDraft", False),
                created_at=pr.get("createdAt", ""),
                updated_at=pr.get("updatedAt", ""),
                ci=_ci_rollup(pr.get("statusCheckRollup")),
                external=self._is_external(gh_repo, number),
            )
        )

    def _is_external(self, gh_repo: str, number: int) -> bool:
        """Whether the PR's author isn't a member of the repo's org (GitHub's REST
        `author_association`; `gh pr view` has no field for it). False when unknown."""
        try:
            association = self._rest(f"repos/{gh_repo}/pulls/{number}", ".author_association")
        except _FetchFailed:
            return False
        return association.strip() not in ("", "MEMBER", "OWNER")

    def review_statuses(self, pairs: list[dict[str, Any]], refresh: bool = False) -> dict[str, str]:
        """For each {github, number}: "reviewed" if the authenticated user has
        submitted a review on it since they were last (re-)requested, "commented"
        if they only commented (conversation or inline) since, else "to_review".
        Who r+'d it doesn't matter here — that's mergebot's own
        state, not this. Cached per (github, number); refresh=True bypasses it.
        Returns {"github#number": status}."""
        uniq = self._uniq_pairs(pairs)
        if not uniq:
            return {}
        if refresh:
            for gh_repo, number in uniq:
                self.cache.invalidate(("review", gh_repo, number))
        self._me()  # resolved once here, not by every PR's thread at the same time
        with ThreadPoolExecutor(max_workers=min(4, len(uniq))) as pool:
            statuses = pool.map(self._review_status, uniq)
        return {
            f"{gh_repo}#{number}": s for (gh_repo, number), s in zip(uniq, statuses, strict=True)
        }

    def _review_status(self, pair: tuple[str, int]) -> str:
        """Cached `_fetch_review_status`; a failed fetch reads as "to_review" but isn't cached."""
        gh_repo, number = pair
        try:
            return self.cache.get(
                ("review", gh_repo, number), lambda: self._fetch_review_status(gh_repo, number)
            )
        except _FetchFailed:
            return "to_review"

    def _fetch_review_status(self, gh_repo: str, number: int) -> str:
        """ "reviewed" if the authenticated user has submitted a review (any state
        — Odoo reviewers mostly leave plain "Comment" reviews, never GitHub's
        formal Approve/Request-changes) more recently than the last time they
        were (re-)requested, "commented" if they only left a conversation or
        inline comment since, else "to_review". Comparing timestamps — not
        GitHub's "current reviewRequests" list — matters here: GitHub only
        drops a user from that list on an Approve/Request-changes review, so
        for a Comment-only review it stays there forever and would otherwise
        always look "still requested"."""
        login = self._me()
        if not login:
            raise _FetchFailed
        my_reviews = self._my_activity_times(
            gh_repo, number, login, "pulls", "reviews", "submitted_at"
        )
        my_comments = self._my_activity_times(
            gh_repo, number, login, "issues", "comments", "created_at"
        ) + self._my_activity_times(gh_repo, number, login, "pulls", "comments", "created_at")
        if not my_reviews and not my_comments:
            return "to_review"
        last_request_at = self._last_review_request(gh_repo, number, login)
        if my_reviews and max(my_reviews) > last_request_at:
            return "reviewed"
        if my_comments and max(my_comments) > last_request_at:
            return "commented"
        return "to_review"

    def _rest(self, path: str, jq: str) -> str:
        """stdout of `gh api <path> --paginate --jq <jq>`. A call normally answers in well under
        a second but now and then stalls for 20s+, so it gets a short timeout and one retry.
        Raises _FetchFailed when gh fails."""
        self.io.log_request(f"gh api {path} --paginate")
        cmd = ["gh", "api", path, "--paginate", "--jq", jq]
        for attempt in (1, 2):
            try:
                r = self.io.run(cmd, timeout=8)
            except subprocess.TimeoutExpired as e:
                if attempt == 2:
                    raise _FetchFailed from e
                continue
            except FileNotFoundError as e:
                raise _FetchFailed from e
            if r.returncode != 0:
                raise _FetchFailed
            return r.stdout
        raise _FetchFailed  # unreachable

    def _my_activity_times(
        self, gh_repo: str, number: int, login: str, kind: str, what: str, field: str
    ) -> list[str]:
        """The `field` timestamps of `login`'s entries in repos/<gh_repo>/<kind>/<number>/<what>
        (a REST call: `gh pr view` goes through GraphQL, which can hang for 30s). A pending
        review has no `submitted_at`, so it never counts. Raises _FetchFailed when gh fails,
        so the caller doesn't cache a guess."""
        out = self._rest(
            f"repos/{gh_repo}/{kind}/{number}/{what}", f'.[] | "\\(.user.login) \\(.{field})"'
        )
        times: list[str] = []
        for line in out.splitlines():
            who, _, at = line.strip().partition(" ")
            if who == login and at and at != "null":
                times.append(at)
        return times

    def _last_review_request(self, gh_repo: str, number: int, login: str) -> str:
        """The most recent time `login` was requested to review this PR (ISO
        timestamp, "" if never) — from the issue timeline, since a PR's current
        `reviewRequests` doesn't carry timing and (per above) often doesn't clear
        at all. Raises _FetchFailed when gh fails."""
        out = self._rest(
            f"repos/{gh_repo}/issues/{number}/timeline",
            '.[] | select(.event=="review_requested") '
            '| {login: (.requested_reviewer.login // ""), at: .created_at}',
        )
        at_times = []
        for line in out.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if obj.get("login") == login and obj.get("at"):
                at_times.append(obj["at"])
        return max(at_times) if at_times else ""

    def review_requests(self, query: str) -> tuple[list[dict[str, Any]], str | None]:
        """The PRs a GitHub issue search returns (e.g. `review-requested:@me`), newest
        update first, as ({github, number, title, body, url, author, external, draft,
        labels, updated_at}, error) — `external`: the author isn't a member of the repo's org. Uncached: a review request is waited on, not polled."""
        return self._fetch_review_requests(query)

    def _fetch_review_requests(self, query: str) -> tuple[list[dict[str, Any]], str | None]:
        self.io.log_request(f"gh api search/issues q={query}")
        jq = (
            '.items[] | {github: (.repository_url | sub(".*/repos/"; "")), number, title, body,'
            " url: .html_url, author: .user.login,"
            ' external: (.author_association | IN("MEMBER", "OWNER") | not),'
            " draft, labels: [.labels[].name],"
            " updated_at}"
        )
        cmd = ["gh", "api", "-X", "GET", "search/issues", "-f", f"q=is:pr {query}"]
        cmd += ["-f", "sort=updated", "-f", "per_page=100", "--jq", jq]
        try:
            r = self.io.run(cmd, timeout=30)
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return [], str(e) or "gh unavailable"
        if r.returncode != 0:
            return [], (r.stderr or "").strip() or "gh failed"
        try:
            return [json.loads(line) for line in r.stdout.splitlines() if line.strip()], None
        except json.JSONDecodeError:
            return [], "unreadable gh output"

    def _me(self) -> str:
        """The authenticated `gh` user's login, cached for the service's lifetime."""
        if self._login is None:
            self.io.log_request("gh api user --jq .login")
            try:
                r = self.io.run(["gh", "api", "user", "--jq", ".login"], timeout=15)
            except (FileNotFoundError, subprocess.TimeoutExpired):
                return ""  # not cached: the next call asks again
            if r.returncode != 0:
                return ""
            self._login = r.stdout.strip()
        return self._login

    @staticmethod
    def _uniq_pairs(pairs: list[dict[str, Any]]) -> list[tuple[str, int]]:
        seen, uniq = set(), []
        for p in pairs:
            gh_repo, number = p.get("github"), p.get("number")
            if not (gh_repo and number) or (gh_repo, number) in seen:
                continue
            seen.add((gh_repo, number))
            uniq.append((gh_repo, number))
        return uniq

    def close_pr(self, github: str, number: int) -> tuple[bool, str | None]:
        """Close a GitHub PR. Returns (ok, error); invalidates the PR cache on
        success so the next fetch reflects the closure."""
        self.io.log_request(f"gh pr close {number} --repo {github}")
        try:
            r = self.io.run(["gh", "pr", "close", str(number), "--repo", github], timeout=30)
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return False, str(e)
        if r.returncode != 0:
            return False, r.stderr.strip().split("\n")[0] or "gh pr close failed"
        self.cache.invalidate()
        return True, None

    def ready_pr(self, github: str, number: int) -> tuple[bool, str | None]:
        """Mark a draft GitHub PR ready for review. Returns (ok, error);
        invalidates the PR cache on success so the next fetch reflects it."""
        self.io.log_request(f"gh pr ready {number} --repo {github}")
        try:
            r = self.io.run(["gh", "pr", "ready", str(number), "--repo", github], timeout=30)
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return False, str(e)
        if r.returncode != 0:
            return False, r.stderr.strip().split("\n")[0] or "gh pr ready failed"
        self.cache.invalidate()
        return True, None

    def post_r_plus(self, github: str, number: int) -> tuple[bool, str | None]:
        """Post the mergebot approval command on a GitHub PR via ``gh``."""
        self.io.log_request(f"gh pr comment {number} --repo {github} --body '@robodoo r+'")
        try:
            r = self.io.run(
                [
                    "gh",
                    "pr",
                    "comment",
                    str(number),
                    "--repo",
                    github,
                    "--body",
                    "@robodoo r+",
                ],
                timeout=30,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return False, str(e)
        if r.returncode != 0:
            return False, r.stderr.strip().split("\n")[0] or "gh pr comment failed"
        self.cache.invalidate()
        return True, None

    def pr_head(self, github: str, number: int) -> tuple[str, str | None]:
        """The head branch ref of a PR by number. Used for forward-port sub-workspaces:
        the mergebot matrix only exposes the target branch (e.g. "master"), while the
        forward-port PR's actual head is fw-bot's `master-<src>-<n>-fw` on odoo-dev.
        Returns (branch, error)."""
        self.io.log_request(f"gh pr view {number} --repo {github} --json headRefName")
        try:
            r = self.io.run(
                ["gh", "pr", "view", str(number), "--repo", github, "--json", "headRefName"],
                timeout=30,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return "", str(e)
        if r.returncode != 0:
            return "", r.stderr.strip().split("\n")[0] or "gh pr view failed"
        try:
            data = json.loads(r.stdout or "{}")
        except ValueError as e:
            return "", str(e)
        return data.get("headRefName", ""), None

    def search_branches(
        self, repos: list[dict[str, Any]], query: str, limit: int = 20
    ) -> tuple[list[dict[str, str]], str | None]:
        """Search the branches of each repo's upstream (`github`) and of its push
        remote's fork (a branch pushed only to the shared dev fork never reaches
        upstream), in ONE `gh api graphql` call: GitHub filters the names itself
        (`refs(query:)` — a case-insensitive substring), so no branch list is ever
        downloaded. The query's longest word is the one GitHub matches; its newest
        matches per repo are then narrowed to those holding every other word too.
        The `limit` most recently committed branch names are kept, newest first.
        Each result carries the git remote to fetch it from (`pull_remote` when
        upstream has it, else the fork's `push_remote`). Returns
        ([{repo: id, branch: name, remote: name}], error or None)."""
        terms = query.lower().split()
        if not terms:
            return [], None
        sources = []  # (repo id, github slug, remote) — upstream first: it wins
        for r in repos:
            upstream = r.get("github") or ""
            if upstream:
                sources.append((r["id"], upstream, r.get("pull_remote") or "origin"))
            fork = self._fork_slug(r)
            if fork and fork != upstream:
                sources.append((r["id"], fork, r.get("push_remote") or "dev"))
        if not sources:
            return [], None
        longest = max(terms, key=len)
        decls, fields, args = ["$q: String!"], [], ["-f", f"q={longest}"]
        for i, (_repo, slug, _remote) in enumerate(sources):
            owner, _, name = slug.partition("/")
            decls += [f"$o{i}: String!", f"$n{i}: String!"]
            args += ["-f", f"o{i}={owner}", "-f", f"n{i}={name}"]
            fields.append(
                f"s{i}: repository(owner: $o{i}, name: $n{i}) {{ refs(refPrefix: "
                f'"refs/heads/", query: $q, first: {_REFS_PER_REPO}, orderBy: '
                "{field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name "
                "target { ... on Commit { committedDate } } } } }"
            )
        gql = f"query({', '.join(decls)}) {{ {' '.join(fields)} }}"
        self.io.log_request(
            f"gh api graphql (branches matching {longest!r} in {len(sources)} repos)"
        )
        try:
            res = self.io.run(["gh", "api", "graphql", "-f", f"query={gql}", *args], timeout=30)
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            return [], f"GitHub's branch search failed: {e}"
        try:
            data = json.loads(res.stdout).get("data") if res.stdout else None
        except json.JSONDecodeError:
            data = None
        if not isinstance(data, dict):
            return [], res.stderr.strip() or "GitHub's branch search failed"
        remote_of: dict[tuple[str, str], str] = {}  # (repo, branch) -> remote to fetch from
        newest: dict[str, str] = {}  # branch -> its latest commit date, across repos
        for i, (repo, _slug, remote) in enumerate(sources):
            # a repo GitHub can't resolve (a fork that doesn't exist) comes back null
            nodes = (((data.get(f"s{i}") or {}).get("refs") or {}).get("nodes")) or []
            for node in nodes:
                branch = node.get("name") or ""
                if not branch or not all(t in branch.lower() for t in terms):
                    continue
                remote_of.setdefault((repo, branch), remote)
                date = (node.get("target") or {}).get("committedDate") or ""
                newest[branch] = max(newest.get(branch, ""), date)
        best = sorted(newest, key=lambda b: (newest[b], b), reverse=True)[: max(1, limit)]
        rank = {b: i for i, b in enumerate(best)}
        hits = sorted(
            ((repo, b, remote) for (repo, b), remote in remote_of.items() if b in rank),
            key=lambda h: rank[h[1]],
        )
        return [{"repo": repo, "branch": b, "remote": remote} for repo, b, remote in hits], None

    def _fork_slug(self, r: dict[str, Any]) -> str | None:
        """The GitHub slug the repo's push remote points at (its dev fork), read from
        the checkout's own remote URL; None without one. A configured path may be
        written "~/…": git -C doesn't expand it."""
        path, push_remote = r.get("path"), r.get("push_remote")
        if not path or not push_remote:
            return None
        try:
            pu = self.io.run(
                ["git", "-C", os.path.expanduser(path), "remote", "get-url", push_remote],
                timeout=10,
                quiet=True,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None
        return parse_github_slug(pu.stdout.strip()) if pu.returncode == 0 else None
