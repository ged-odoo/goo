"""Runbot (JSON API) and mergebot (HTML scraping): CI status, bundles and database
dumps, mergebot PR state, the CI (stagings) dashboard, and hoot [MEMINFO] memory logs."""

import html as html_lib
import json
import re
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any

from ..cache import TTLCache

RUNBOT_BASE = "https://runbot.odoo.com"
MERGEBOT_BASE = "https://mergebot.odoo.com"


# ─────────────────────────── Runbot (JSON API + HTML) ───────────────────────

# runbot's JSON API (RUNBOT_BASE/runbot/api): bundles, batches and builds by id or
# name. It gives the CI status, the database dumps and the build logs. Two things it
# doesn't list are still read off the HTML of the rd-1 page, which lists the bundles
# of the R&D project, one row each (name, github branch/PR links): the starred
# (sticky) series (master, 19.0, saas-19.4, …) and the github branches/PRs a pasted
# bundle carries (RunbotService._bundle_html).
_BUNDLE_ROW_RE = re.compile(r'class="[^"]*\bbundle_row\b[^"]*"')
_BUNDLE_LINK_RE = re.compile(r'href="/runbot/bundle/(\d+)"[^>]*title="View Bundle ([^"]+)"')
_RD_PROJECT = 1  # the R&D project: where the branches of Odoo's own repos live


def parse_starred_bundles(html: str) -> list[tuple[str, str]]:
    """[(version, bundle_id)] for the starred bundles on a runbot project page, in
    page order (newest series first)."""
    starts = [m.start() for m in _BUNDLE_ROW_RE.finditer(html or "")]
    out = []
    for i, start in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else start + 4000
        chunk = html[start:end]
        if "fa fa-star" not in chunk:
            continue
        m = _BUNDLE_LINK_RE.search(chunk)
        if m:
            out.append((m.group(2), m.group(1)))
    return out


def _api_get(io: Any, path: str, timeout: float = 20) -> Any:
    """The parsed JSON of a runbot API route (None when it can't be read)."""
    text, err = io.http_get(f"{RUNBOT_BASE}/runbot/api/{path}", timeout=timeout)
    if err or not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


class RunbotService:
    """Runbot CI status, bundle lookup and database dumps, read from runbot.odoo.com."""

    def __init__(self, io: Any, cache: TTLCache) -> None:
        self.io = io
        self.cache = cache

    def statuses(self, branches: list[str], refresh: bool = False) -> dict[str, dict[str, Any]]:
        """{branch: {result, running}} for the given branches, cached per branch
        and fetched in parallel. Pass refresh=True to bypass the cache."""
        branches = [b for b in dict.fromkeys(branches) if b]  # unique, non-empty
        if not branches:
            return {}
        if refresh:
            for b in branches:
                self.cache.invalidate(b)
        with ThreadPoolExecutor(max_workers=min(8, len(branches))) as pool:
            states = pool.map(lambda b: self.cache.get(b, lambda b=b: self._status(b)), branches)
            return dict(zip(branches, states, strict=False))

    def _bundle(self, name: str, batches: int = 0) -> dict[str, Any] | None:
        """The R&D bundle `name` names (a bundle id or `<name>-<id>` slug too), with
        its last `batches` batches; None when runbot has none or can't be read."""
        query = f"project_id={_RD_PROJECT}" + (f"&batch_history={batches}" if batches else "")
        found = _api_get(self.io, f"bundle/{urllib.parse.quote(name, safe='')}?{query}")
        return found[0] if isinstance(found, list) and found else None

    def _bundle_named(self, branch: str, batches: int = 0) -> dict[str, Any] | None:
        """The R&D bundle whose name is exactly `branch`. The API reads a trailing
        `-<digits>` as a bundle id (`master-fix-123456` is bundle 123456), so a name
        that comes back as another bundle is looked up by the id its listing row gives."""
        bundle = self._bundle(branch, batches)
        if bundle and bundle["name"] != branch:
            link = _BUNDLE_LINK_RE.search(self._bundle_html(branch))
            bundle = self._bundle(link.group(1), batches) if link else None
        return bundle

    _STATUS_BATCHES = 10  # how far back _status looks for a finished batch

    def _status(self, branch: str) -> dict[str, Any]:
        """{result, running, url} for a branch's runbot bundle. `running` is true while
        the newest batch has builds still in progress (or none yet), `result`
        ("success"/"failure"/"") is the newest finished batch's. `url` is the bundle
        page (""=no bundle); the UI links to it."""
        bundle = self._bundle_named(branch, self._STATUS_BATCHES)
        last = bundle and bundle.get("last_batch")
        if not bundle or not last:
            return {"result": "", "running": False, "url": ""}
        running = last.get("global_state") != "done"
        result = ""
        for batch in bundle.get("batches") or []:
            if batch["id"] == last["id"] and running:
                continue
            if batch.get("category") != last.get("category") or batch.get("state") != "done":
                continue
            result = {"ok": "success", "ko": "failure", "killed": "failure"}.get(
                batch.get("result"), ""
            )
            if result:
                break
        return {
            "result": result,
            "running": running,
            "url": f"{RUNBOT_BASE}/runbot/bundle/{bundle['id']}",
        }

    def bundle_info(self, url: str | None) -> tuple[dict[str, Any] | None, str | None]:
        """The bundle a pasted runbot URL names: (info, error) with info =
        {name, branches, prs, dumps}. `name` is the bundle (= branch) name; `branches`
        lists the github repos carrying the branch (the row's `tree` links — dev forks
        for colleagues' work); `prs` the pull requests the bundle shows. The URL names
        the bundle by name, id or canonical `<name>-<id>` slug; its branches and PRs
        are read off its row of the R&D listing (see _bundle_html) — none when the
        listing doesn't show it."""
        m = re.match(r"https?://runbot\.odoo\.com/runbot/bundle/([^\s?#/]+)", (url or "").strip())
        if not m:
            return None, "not a runbot bundle URL (https://runbot.odoo.com/runbot/bundle/…)"
        bundle = self._bundle(urllib.parse.unquote(m.group(1)), self._HISTORY)
        if not bundle:
            return None, "no such bundle in runbot's R&D project"
        row = self._bundle_html(bundle["name"])
        branches, prs, seen = [], [], set()
        for github, branch in re.findall(r'github\.com/([\w.-]+/[\w.-]+)/tree/([^"\s<>]+)', row):
            if ("t", github, branch) not in seen:
                seen.add(("t", github, branch))
                branches.append({"github": github, "branch": branch})
        for github, number in re.findall(r"github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)", row):
            if ("p", github, number) not in seen:
                seen.add(("p", github, number))
                prs.append({"github": github, "number": int(number)})
        info = {
            "name": bundle["name"],
            "branches": branches,
            "prs": prs,
            "dumps": self._bundle_dumps(bundle),
        }
        return info, None

    # ── database dumps ───────────────────────────────────────────────────────
    # Every runbot build leaves its databases dumped next to its logs (an odoo dump:
    # dump.sql + filestore/) — the very zip runbot's own `restore` build step
    # downloads to seed a child build. The API lists them in each build's `databases`.
    # Used by "Restore runbot database" in the create-workspace form — for a pasted
    # bundle (bundle_info) and for a workspace forked off a sticky series (dumps).

    def dumps(self, branch: str, refresh: bool = False) -> list[dict[str, Any]]:
        """The dumps of `branch`'s bundle — "the runbot database for master / 19.0 /
        saas-19.4 / …", for a workspace forked off a sticky series rather than picked
        up from a pasted bundle URL. Works for any branch with a bundle in the R&D
        project; [] when there's none, in which case the create form simply doesn't
        offer the restore.

        Cached under a tuple key, out of the way of the bare branch names the status
        cache uses — the create form asks on every open, and a bundle's latest batch
        doesn't change from one dialog to the next."""
        key = ("dumps", branch)
        if refresh:
            self.cache.invalidate(key)
        return self.cache.get(key, lambda: self._dumps(branch))

    def _dumps(self, branch: str) -> list[dict[str, Any]]:
        bundle = self._bundle_named(branch, self._HISTORY)
        return self._bundle_dumps(bundle) if bundle else []

    _MAX_BATCHES = 4  # how many batches _bundle_dumps reads, looking for one that has dumps
    _HISTORY = 10  # the batches fetched with the bundle (of every category)

    def _bundle_dumps(self, bundle: dict[str, Any]) -> list[dict[str, Any]]:
        """[{build, slot, db, url, size}] — one entry per database dumped by the
        builds of the bundle's newest USABLE batch ("all" and "base" for the Community
        and Enterprise runs, "design-theme" for Design-themes; the Documentation build
        dumps none).

        Newest batch first, falling back to the one before it when that yields
        nothing — neither "the latest" nor "any" batch is the right one to read. A
        batch created moments ago has no builds yet (runbot fills them in over the
        following minutes), and runbot prunes old builds' directories, so what we
        want is the newest batch that still HAS its dumps. Bounded to the few most
        recent, so a bundle whose dumps are all long gone costs a handful of probes
        rather than fifty.

        Each candidate is HEAD-probed (in parallel) and only offered if it is really
        still served — the alternative is letting the user tick a restore that only
        fails once the workspace has already been created — and that probe doubles as
        the size we label it with."""
        last = bundle.get("last_batch") or {}
        batches = bundle.get("batches") or ([last] if last else [])
        own = [b for b in batches if b.get("category") == last.get("category")]
        for batch in own[: self._MAX_BATCHES]:
            detail = _api_get(self.io, f"batch/{batch['id']}?depth=0&logs=none")
            if not isinstance(detail, list) or not detail:
                continue
            dumps = self._probe_dumps(self._batch_dump_candidates(detail[0]))
            if dumps:
                return dumps
        return []

    @staticmethod
    def _batch_dump_candidates(batch: dict[str, Any]) -> list[dict[str, str]]:
        """[{build, slot, db, url}] for one batch, read off its slots' builds — before
        any check that the dump is still on disk."""
        candidates = []
        for slot in batch.get("slots") or []:
            build = slot.get("build")
            if not build:
                continue
            for database in build.get("databases") or []:
                if database.get("name") and database.get("url"):
                    candidates.append(
                        {
                            "build": str(build["id"]),
                            "slot": slot["trigger"]["name"],
                            "db": database["name"],
                            "url": database["url"],
                        }
                    )
        return candidates

    def _probe_dumps(self, candidates: list[dict[str, str]]) -> list[dict[str, Any]]:
        """The candidates whose zip is actually still served, each with its size."""
        if not candidates:
            return []
        with ThreadPoolExecutor(max_workers=min(8, len(candidates))) as pool:
            probes = list(pool.map(lambda c: self.io.http_head(c["url"]), candidates))
        return [
            {**c, "size": size}
            for c, (status, size, _err) in zip(candidates, probes, strict=False)
            if status == 200
        ]

    # ── R&D listing (HTML) ───────────────────────────────────────────────────

    def sticky_bundles(self, refresh: bool = False) -> dict[str, str]:
        """{version: bundle id} for runbot's sticky (starred) series — master, 19.0,
        saas-19.4, … Cached under a tuple key, so it can never collide with the bare
        branch names the status cache uses. {} if the page can't be read."""
        key = ("sticky",)
        if refresh:
            self.cache.invalidate(key)
        versions = self.cache.get(key, self._fetch_sticky)
        if not versions:
            self.cache.invalidate(key)  # an unreadable page is retried, not cached
        return versions

    def _fetch_sticky(self) -> dict[str, str]:
        html, err = self.io.http_get(f"{RUNBOT_BASE}/runbot/rd-1", timeout=20)
        return {} if err else dict(parse_starred_bundles(html))

    def search_bundles(self, query: str) -> list[str]:
        """The names of the R&D bundles runbot's own search matches (its rd-1 page
        with ?search=), in page order — [] if the page can't be read."""
        url = f"{RUNBOT_BASE}/runbot/rd-1?search={urllib.parse.quote(query)}"
        html, err = self.io.http_get(url, timeout=20)
        if err:
            return []
        return list(dict.fromkeys(name for _id, name in _BUNDLE_LINK_RE.findall(html)))

    def _bundle_html(self, name: str) -> str:
        """The R&D listing's row for the bundle named exactly `name` ("" when the
        listing doesn't show it). The search also lists every bundle whose name merely
        contains it (and the starred series), so the row is matched on the exact name."""
        url = f"{RUNBOT_BASE}/runbot/r-d-1?search={urllib.parse.quote(name)}"
        html, err = self.io.http_get(url, timeout=20)
        if err or not html:
            return ""
        for row in _BUNDLE_ROW_RE.split(html)[1:]:
            m = _BUNDLE_LINK_RE.search(row)
            if m and html_lib.unescape(m.group(2)) == name:
                return row
        return ""


# ─────────────────────────── Mergebot (HTML scraping) ───────────────────────

MERGEBOT_STATES = frozenset(
    (
        "merged",
        "staged",
        "staging",
        "blocked",
        "ready",
        "approved",
        "validated",
        "mergeable",
        "reviewed",
        "squashed",
        "pending",
        "error",
        "closed",
    )
)


class MergebotService:
    """Mergebot merge-queue state for a PR, scraped from mergebot.odoo.com."""

    def __init__(self, io: Any, cache: TTLCache) -> None:
        self.io = io
        self.cache = cache

    def statuses(
        self, prs: list[dict[str, Any]], refresh: bool = False
    ) -> tuple[dict[str, str], dict[str, str], dict[str, list[dict[str, Any]]], list[str]]:
        """Return ({"github#number": state}, {"github#number": detail},
        {"github#number": forward-port matrix}, [unsupported repos]) for the given
        PRs, cached per PR and fetched in parallel. Pass refresh=True to bypass the
        cache. `detail` (omitted when empty) lists the unmet merge requirements behind
        a blocked state, e.g. "Review, CI". Forward-port rows only contain branches
        after the requested PR's target branch; empty cells are retained so the UI can
        show branches which are still waiting for fw-bot.

        A repo is reported "unsupported" when, in this batch, at least one of its PRs
        404s (no mergebot page) and none of its PRs is reachable — so the caller can
        remember it and stop asking. A repo with one un-indexed 404 but another
        reachable PR is NOT unsupported (its reachable PR clears it)."""
        prs = [p for p in prs if p.get("github") and p.get("number")]
        if not prs:
            return {}, {}, {}, []
        if refresh:
            for p in prs:
                self.cache.invalidate(f"{p['github']}#{p['number']}")
        with ThreadPoolExecutor(max_workers=min(8, len(prs))) as pool:
            results = list(
                pool.map(
                    lambda p: self.cache.get(
                        f"{p['github']}#{p['number']}",
                        lambda p=p: self._status(p["github"], p["number"]),
                    ),
                    prs,
                )
            )
        states, details, forward_ports, reachable, missing = {}, {}, {}, set(), set()
        for p, (state, detail, ports, _linked, supported) in zip(prs, results, strict=False):
            key = f"{p['github']}#{p['number']}"
            states[key] = state
            if detail:
                details[key] = detail
            if supported:
                # An empty list is meaningful: the page was parsed, but this PR has
                # no subsequent branches. It also distinguishes a fetched merged PR
                # from a client-side persisted "merged" seed.
                forward_ports[key] = ports
            if supported and state == "merged" and not self._chain_settled(ports, p["github"]):
                # a merged PR's matrix keeps growing as fw-bot opens and merges its
                # forward ports: re-scrape it on the next ask until the chain is done
                self.cache.invalidate(key)
            if supported is None:
                # transient failure — don't pin a blank for the whole TTL
                self.cache.invalidate(key)
            elif supported:
                reachable.add(p["github"])
            else:
                # 404 — the repo may genuinely not be on mergebot, OR the PR is just
                # too fresh to be indexed (a new PR appears within minutes). Report it
                # for this batch's unsupported bookkeeping, but drop the cache entry:
                # pinning the blank for the full TTL (8h) would hide the real state
                # long after mergebot picks the PR up. Callers dedup per session, so
                # the re-asks stay cheap.
                self.cache.invalidate(key)
                missing.add(p["github"])
        unsupported = sorted(missing - reachable)
        return states, details, forward_ports, unsupported

    @staticmethod
    def _chain_settled(ports: list[dict[str, Any]], github: str) -> bool:
        """Whether nothing is left for fw-bot to open or mergebot to merge in
        `github`: every forward-port row holds merged pulls of it, up to the end or
        to a closed one (which stops the chain)."""
        for row in ports:
            pulls = [
                pull for cell in row["cells"] for pull in cell["pulls"] if pull["github"] == github
            ]
            if any(re.match(r"closed\b", pull["status"], re.I) for pull in pulls):
                return True
            if not pulls or not all(re.match(r"merged\b", pull["status"], re.I) for pull in pulls):
                return False
        return True

    def linked(
        self, github: str, number: int
    ) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        """(source, linked) for a PR: the {github, number} of the PR its forward-port
        chain starts from in its own repo (itself unless it's a forward port), and of
        the PRs mergebot batches with that source: the other pulls on the source's row
        of the forward-port matrix (e.g. the enterprise PR of a community one). Always
        re-scraped, refreshing the cached status too; (None, []) when the page can't
        be read."""
        key = f"{github}#{number}"
        self.cache.invalidate(key)
        _state, _detail, _ports, batch, supported = self.cache.get(
            key, lambda: self._status(github, number)
        )
        if not supported:
            self.cache.invalidate(key)  # 404 / transient: re-askable, as in statuses
        return batch

    def _status(
        self, github: str, number: int
    ) -> tuple[
        str,
        str,
        list[dict[str, Any]],
        tuple[dict[str, Any] | None, list[dict[str, Any]]],
        bool | None,
    ]:
        """(merge state, detail, forward ports, (source, linked), supported).

        `supported` is False on a 404 and None on a transient failure. State is
        rendered inconsistently (a colored <p> for blocked/staged/ready/…, an alert
        <div> for merged/closed), so scan for the first colored element whose leading
        word is known. The same page's table is the authoritative forward-port chain.
        """
        html, err = self.io.http_get(f"{MERGEBOT_BASE}/{github}/pull/{number}")
        if err:
            return "", "", [], (None, []), (False if "404" in err else None)
        state = ""
        for m in re.finditer(
            r'<\w+[^>]*class="[^"]*(?:\bbg-\w+|\balert\b)[^"]*"[^>]*>(.*?)</', html, re.S
        ):
            txt = re.sub(r"<[^>]+>", " ", m.group(1)).strip()
            if not txt:
                continue
            word = re.sub(r"[^a-z]", "", txt.split()[0].lower())
            if word in MERGEBOT_STATES:
                state = word
                break
        ports, batch = self._matrix(html, github, number)
        return state, self._blocked_reasons(html), ports, batch, True

    @staticmethod
    def _html_text(fragment: str) -> str:
        text = re.sub(r"<[^>]+>", " ", fragment)
        return re.sub(r"\s+", " ", html_lib.unescape(text)).strip()

    @staticmethod
    def _html_attr(attrs: str, name: str) -> str:
        match = re.search(rf"\b{re.escape(name)}\s*=\s*(?:\"([^\"]*)\"|'([^']*)')", attrs, re.I)
        return (
            (match.group(1) if match and match.group(1) is not None else match.group(2))
            if match
            else ""
        )

    def _matrix(
        self, html: str, github: str, number: int | str
    ) -> tuple[list[dict[str, Any]], tuple[dict[str, Any] | None, list[dict[str, Any]]]]:
        """Parse the forward-port matrix below a PR: (the rows after the PR's own,
        (source, linked)). The matrix starts at the chain's source branch: `source` is
        the {github, number} of the first pull of the PR's repo, `linked` those of the
        other pulls on the source's row.

        Each row keeps one cell per repository because linked community/enterprise
        chains can progress independently. A cell can contain multiple PRs (conflict
        resolutions sometimes create siblings), hence the nested ``pulls`` list.
        """
        table = re.search(
            r'<table\b[^>]*class="[^"]*\btable-bordered\b[^"]*"[^>]*>(.*?)</table>',
            html,
            re.S | re.I,
        )
        if not table:
            return [], (None, [])
        table_html = table.group(1)
        head = re.search(r"<thead\b[^>]*>(.*?)</thead>", table_html, re.S | re.I)
        if not head:
            return [], (None, [])
        repositories = [
            self._html_text(body)
            for _, body in re.findall(r"<th\b([^>]*)>(.*?)</th>", head.group(1), re.S | re.I)
        ][1:]
        repositories = [repo for repo in repositories if re.fullmatch(r"[^/\s]+/[^/\s]+", repo)]
        if not repositories:
            return [], (None, [])

        body = re.search(r"<tbody\b[^>]*>(.*?)</tbody>", table_html, re.S | re.I)
        if not body:
            return [], (None, [])
        rows = []
        target_index = None
        wanted_number = int(number)
        for _row_attrs, row_html in re.findall(
            r"<tr\b([^>]*)>(.*?)</tr>", body.group(1), re.S | re.I
        ):
            raw_cells = re.findall(r"<td\b([^>]*)>(.*?)</td>", row_html, re.S | re.I)
            if not raw_cells:
                continue
            branch = self._html_text(raw_cells[0][1])
            if not branch:
                continue
            cells = []
            contains_requested = False
            for repository, (cell_attrs, cell_html) in zip(
                repositories, raw_cells[1:], strict=False
            ):
                cell_classes = self._html_attr(cell_attrs, "class").split()
                pulls = []
                for span_attrs, span_html in re.findall(
                    r"<span\b([^>]*)>(.*?)</span>", cell_html, re.S | re.I
                ):
                    title = self._html_attr(span_attrs, "title")
                    details = [
                        self._html_text(sup)
                        for sup in re.findall(r"<sup\b[^>]*>(.*?)</sup>", span_html, re.S | re.I)
                    ]
                    detail = ", ".join(part for part in details if part)
                    for slug, pull_number in re.findall(
                        r'href=["\']/([^"\']+?/[^"\']+?)/pull/(\d+)["\']', span_html, re.I
                    ):
                        pull_number = int(pull_number)
                        category = "pending"
                        if "table-success" in cell_classes:
                            category = "success"
                        elif "table-warning" in cell_classes:
                            category = "warning"
                        elif "table-danger" in cell_classes:
                            category = "danger"
                        pulls.append(
                            {
                                "github": slug,
                                "number": pull_number,
                                "status": title or "pending",
                                "detail": detail,
                                "category": category,
                            }
                        )
                        if slug == github and pull_number == wanted_number:
                            contains_requested = True
                cells.append({"repository": repository, "pulls": pulls})
            rows.append({"branch": branch, "cells": cells})
            if contains_requested:
                target_index = len(rows) - 1

        if target_index is None:
            return [], (None, [])
        source_row, source = next(
            (row, pull)
            for row in rows
            for cell in row["cells"]
            for pull in cell["pulls"]
            if pull["github"] == github
        )
        linked = [
            {"github": pull["github"], "number": pull["number"]}
            for cell in source_row["cells"]
            for pull in cell["pulls"]
            if pull is not source
        ]
        source = {"github": source["github"], "number": source["number"]}
        return rows[target_index + 1 :], (source, linked)

    def _blocked_reasons(self, html: str) -> str:
        """The unmet merge requirements from the page's `todo` checklist: the labels
        of the top-level <li> items not marked satisfied (class 'ok'), joined like
        "Review, CI". Nested per-CI-check items begin with an <a>, so their empty
        leading text excludes them. Returns '' when nothing is unmet / no checklist."""
        start = re.search(r'<ul\b[^>]*class="[^"]*\btodo\b[^"]*"[^>]*>', html, re.I)
        if not start:
            return ""
        depth = 1
        end = len(html)
        for tag in re.finditer(r"</?ul\b[^>]*>", html[start.end() :], re.I):
            depth += -1 if tag.group(0).lower().startswith("</") else 1
            if depth == 0:
                end = start.end() + tag.start()
                break
        checklist = html[start.end() : end]
        reasons = []
        for m in re.finditer(r'<li(?:[^>]*\bclass="([^"]*)")?[^>]*>([^<]*)', checklist):
            label = re.sub(r"\s+", " ", m.group(2)).strip()
            if not label or "ok" in (m.group(1) or "").split():
                continue
            reasons.append(label)
        return ", ".join(reasons)[:200]


# ─────────────────────────── CI dashboard (mergebot stagings) ───────────────

# staging row colour → outcome. bg-info is in-progress (not a terminal state).
_STAGING_STATE = {
    "bg-success": "merged",
    "bg-danger": "failed",
    "bg-gray-lighter": "killed",
    "bg-info": "pending",
}
_STAGING_ROW_RE = re.compile(r'<tr\b[^>]*class="\s*(bg-[a-z-]+)\s*"[^>]*>(.*?)</tr>', re.S)
_STAGED_AT_RE = re.compile(r"Staged at (\d{4}-\d{2}-\d{2}) [\d:]+Z")
_PR_RE = re.compile(r"github\.com/([^/\s\"']+/[^/\s\"']+)/pull/(\d+)")
# the "Next >" link back in time: /runbot_merge/1?until=<datetime>&state=
_NEXT_UNTIL_RE = re.compile(r'href="/runbot_merge/\d+\?until=([^&"]*)&(?:amp;)?state=')


class CiService:
    """Per-day merge-queue stats scraped from the mergebot stagings page
    (mergebot.odoo.com/runbot_merge/<branch>, master = 1).

    Each colour-coded staging row is one "batch": bg-success = merged,
    bg-danger = failed, bg-gray-lighter = killed, bg-info = in-progress. Days are
    the UTC staged date. A completed day (before today UTC) is immutable, so once
    fully scanned its stats are persisted to disk and never re-fetched; only today
    (and any gap not yet cached) is fetched live."""

    MAX_PAGES = 40  # ~1 day/page — a hard stop so a parse miss can't loop forever

    def __init__(self, io: Any, cache_path: str, branch: int | str = 1) -> None:
        self.io = io
        self.cache_path = cache_path
        self.branch = branch

    # ── on-disk cache of immutable completed days ─────────────────────────────
    # {"oldest_complete": "YYYY-MM-DD" | None, "days": {"YYYY-MM-DD": {...}}}
    def _load_cache(self) -> dict[str, Any]:
        data, _ = self.io.read_json_file(self.cache_path)
        if not isinstance(data, dict):
            return {"oldest_complete": None, "days": {}}
        data.setdefault("days", {})
        data.setdefault("oldest_complete", None)
        return data

    def _save_cache(self, cache: dict[str, Any]) -> None:
        self.io.write_json_file(self.cache_path, cache)

    def _fetch_page(self, until: str | None) -> tuple[str, str | None]:
        url = f"{MERGEBOT_BASE}/runbot_merge/{self.branch}"
        if until:
            url += f"?until={urllib.parse.quote(until)}&state="
        return self.io.http_get(url, timeout=30)

    @staticmethod
    def _blank_day(d: str) -> dict[str, Any]:
        return {
            "date": d,
            "batches": 0,
            "merged": 0,
            "failed": 0,
            "killed": 0,
            "pending": 0,
            "prs_merged": 0,
        }

    @classmethod
    def _parse_page(cls, html: str) -> tuple[list[dict[str, Any]], str | None]:
        """Return (rows, next_until). rows = [{date, state, prs}] newest-first."""
        rows = []
        for cls_name, body in _STAGING_ROW_RE.findall(html):
            m = _STAGED_AT_RE.search(body)
            if not m:
                continue
            state = _STAGING_STATE.get(cls_name)
            if not state:
                continue
            prs = {f"{repo}#{num}" for repo, num in _PR_RE.findall(body)}
            rows.append({"date": m.group(1), "state": state, "prs": len(prs)})
        nxt = _NEXT_UNTIL_RE.search(html)
        return rows, (html_lib.unescape(nxt.group(1)) if nxt else None)

    def merge_stats(self, days: int = 14, refresh: bool = False) -> list[dict[str, Any]]:
        """Per-day stats for the last `days` days (today back), newest-first.

        Walks the stagings pages back in time, folding each row into its UTC day.
        Completed days already on disk are reused; only today (or an uncached gap)
        is fetched. Returns a list of day dicts."""
        today = datetime.now(timezone.utc).date()
        cutoff = today - timedelta(days=days - 1)
        cache = self._load_cache()
        if refresh:
            cache = {"oldest_complete": None, "days": {}}
        cached_days = cache["days"]
        oldest_complete = cache.get("oldest_complete")

        # if every completed day in the window is already cached, we only need to
        # rescan today; otherwise scan the whole window down to the cutoff.
        have_window = (
            not refresh and oldest_complete is not None and oldest_complete <= cutoff.isoformat()
        )
        target = today if have_window else cutoff  # stop once a row predates this

        fresh = {}  # date -> aggregated counters, from this run's live scan
        oldest_seen = None
        exhausted = False  # reached the end of mergebot's history (no "Next >")
        until = None
        for _ in range(self.MAX_PAGES):
            html, err = self._fetch_page(until)
            if err or not html:
                break
            rows, until = self._parse_page(html)
            if not rows:
                break
            for row in rows:
                d = row["date"]
                agg = fresh.setdefault(d, self._blank_day(d))
                agg["batches"] += 1
                agg[row["state"]] += 1
                if row["state"] == "merged":
                    agg["prs_merged"] += row["prs"]
            oldest_seen = rows[-1]["date"]
            if until is None:
                exhausted = True
                break
            if oldest_seen < target.isoformat():
                break

        # A freshly scanned day is complete once we've read past it — i.e. seen a
        # row strictly older (so no more of that day can be on a later page), or hit
        # the end of history. Persist the complete days that are before today (today
        # is always volatile), and advance the "everything from here to today is
        # covered" marker so the next call can skip them.
        today_iso = today.isoformat()

        def complete(d: str) -> bool:
            return d < today_iso and (exhausted or (oldest_seen is not None and d > oldest_seen))

        for d, agg in fresh.items():
            if complete(d):
                cached_days[d] = agg
        complete_days = [d for d in fresh if complete(d)]
        if complete_days:
            oldest_complete = (
                min(complete_days)
                if oldest_complete is None
                else min(oldest_complete, min(complete_days))
            )
        cache["oldest_complete"] = oldest_complete
        self._save_cache(cache)

        # assemble the window, newest first: today (and partial days) from the live
        # scan, completed days from cache, missing days as zeros.
        out = []
        d = today
        while d >= cutoff:
            iso = d.isoformat()
            if iso == today_iso:
                out.append(fresh.get(iso) or self._blank_day(iso))
            else:
                out.append(cached_days.get(iso) or fresh.get(iso) or self._blank_day(iso))
            d -= timedelta(days=1)
        return out

    def queue(self) -> int | None:
        """The current 'Awaiting' queue size for this branch — batches approved but
        not yet staged — scraped from the root runbot_merge dashboard. Volatile (the
        queue drains constantly), so uncached. Returns the PR count, or None if the
        page can't be read."""
        html, err = self.io.http_get(f"{MERGEBOT_BASE}/runbot_merge", timeout=30)
        if err or not html:
            return None
        # isolate this branch's block: its <h2><a href="/runbot_merge/<id>"> heading
        # up to the next branch/project heading
        start = html.find(f'href="/runbot_merge/{self.branch}"')
        if start == -1:
            return None
        rest = html[start:]
        nxt = re.search(r'href="/runbot_merge/\d+"', rest[1:])
        block = rest[: nxt.start() + 1] if nxt else rest
        # the Awaiting section is class="pr-listing pr-awaiting" (the Splits section is
        # "splits pr-awaiting"); count the PR links up to the next sibling <div>
        aw = re.search(r'class="[^"]*\bpr-listing pr-awaiting\b[^"]*"', block)
        if not aw:
            return 0
        seg = block[aw.end() :]
        end = seg.find("<div")
        if end != -1:
            seg = seg[:end]
        return len(re.findall(r"/pull/\d+", seg))


# ─────────────────────────── Memory (hoot [MEMINFO] logs) ───────────────────


class MemoryService:
    """Hoot [MEMINFO] memory-usage comparison across build log URLs the user
    picks explicitly. Not cached — the user is comparing a hand-picked set of
    builds, not polling for updates, so every "Draw graph" fetches fresh."""

    _MEMINFO_RE = re.compile(
        r".*(\.MobileWebSuite|\.WebSuite).*:\s+\[MEMINFO\]\s+([^ ]+)\s+\(after GC\)\s+-\s+used:\s+(\d+)"
    )

    # step names whose log offers [MEMINFO] lines — checked in this order, first
    # match wins, so a build offering both takes the dedicated qunit-only run
    _MEMINFO_STEP_NAMES = ("start_qunit_only", "test_only_no_limit_no_autotags")

    def __init__(self, io: Any) -> None:
        self.io = io

    def parse_log(self, text: str) -> list[tuple[str, int, bool]]:
        """[(suite_name, used_bytes, is_mobile)] from a hoot build log."""
        results = []
        for line in text.splitlines():
            if "[MEMINFO] @" not in line:
                continue
            m = self._MEMINFO_RE.match(line)
            if m:
                suite_type, suite_name, used = m.group(1), m.group(2), int(m.group(3))
                results.append((suite_name, used, suite_type == ".MobileWebSuite"))
        return results

    def fetch(
        self, builds: list[dict[str, Any]], with_mobile: bool = False
    ) -> list[dict[str, Any]]:
        """[{suite, <label>: bytes, ...}] — one row per suite, one column per
        build — for a list of {"label", "url"} builds fetched in parallel, or
        {"label", "content"} builds (a log uploaded from disk) parsed directly."""
        to_fetch = [b for b in builds if b.get("url") and not b.get("content")]

        def fetch_one(build: dict[str, Any]) -> tuple[str, list[tuple[str, int, bool]]]:
            html, err = self.io.http_get(build["url"], timeout=60)
            return build.get("label", ""), ([] if err else self.parse_log(html))

        per_build = {}
        if to_fetch:
            with ThreadPoolExecutor(max_workers=min(16, len(to_fetch))) as pool:
                per_build = dict(pool.map(fetch_one, to_fetch))
        for b in builds:
            if b.get("content"):
                per_build[b.get("label", "")] = self.parse_log(b["content"])

        rows, seen = [], {}
        for build in builds:
            label = build.get("label", "")
            for suite_name, used, is_mobile in per_build.get(label, []):
                if not with_mobile and is_mobile:
                    continue
                if suite_name not in seen:
                    seen[suite_name] = len(rows)
                    rows.append({"suite": suite_name})
                rows[seen[suite_name]][label] = used
        return rows

    def batch_builds(self, url: str) -> list[dict[str, str]]:
        """[{"label", "url"}] of raw step-log URLs (one of `_MEMINFO_STEP_NAMES`)
        for the builds of a runbot batch or build page that ran one of those steps —
        the Memory panel's bulk import of a batch's builds (fetch parses [MEMINFO]
        lines out of the raw log text). The builds, children included, come from the
        runbot API and each lists its step logs. Not cached: a one-off user action,
        not a periodic poll."""
        m = re.search(r"/runbot/(batch|build)/(\d+)(?:/build/(\d+))?", url)
        if not m:
            return []
        if m.group(3) or m.group(1) == "build":
            found = _api_get(self.io, f"build/{m.group(3) or m.group(2)}?depth=3&logs=none")
        else:
            batch = _api_get(self.io, f"batch/{m.group(2)}?depth=3&logs=none")
            found = (
                [s["build"] for s in batch[0].get("slots", []) if s.get("build")] if batch else []
            )
        builds: list[dict[str, str]] = []
        seen: set[int] = set()

        def visit(build: dict[str, Any]) -> None:
            logs = {f["name"]: f["url"] for f in build.get("log_files", [])}
            step = next((s for s in self._MEMINFO_STEP_NAMES if s in logs), None)
            if step and build["id"] not in seen:
                seen.add(build["id"])
                builds.append({"label": str(build["id"]), "url": logs[step]})
            for child in build.get("children", []):
                visit(child)

        for build in found if isinstance(found, list) else []:
            visit(build)
        return builds
