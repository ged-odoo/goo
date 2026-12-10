"""Optional daily cleanup of merged worktree workspaces.

Off by default (see the cleanup_enabled setting) — this deletes things
automatically, so it's opt-in. When enabled, runs as a daemon thread (loop())
started from server.main(): at startup, then every 24h, for as long as goo
stays running. Also runnable directly — `python3 -m backend.cleanup
[--dry-run]` — which always runs once regardless of the setting, since running
it by hand is an explicit request.

Deletes a workspace's worktrees, local branches, database, and filestore once
every checkout that has a PR shows it merged (skipped entirely if no checkout
has a PR yet — work in progress), and only if no worktree has uncommitted
changes. The branch of a detached (review) worktree is kept: it isn't the
workspace's own. Nothing may be left to do: every forward-port PR of a merged PR must be
merged too, and every sub-workspace (at any depth) must itself be done and clean —
otherwise the whole tree is kept. "Merged" checks mergebot's own state first (a mergebot-merged PR
routinely shows GitHub state "closed", not "merged" — mergebot integrates by
its own rebase/squash and just closes the PR via the API), falling back to
GitHub's PR state for a repo mergebot doesn't track. A PR that's closed
without merging is still not a blocker if it was empty (0 changed files) —
Odoo's multi-repo bundle workflow opens one per touched repo even when a repo
ends up needing nothing, and that PR just gets closed rather than merged
(see _pr_is_empty). Branches are deleted locally only, never on the remote —
recoverable from there if this ever gets something wrong.
"""

import argparse
import json
import logging
import logging.handlers
import os
import subprocess
import sys
import time
from typing import Any

from . import effects
from .logfile import LOG_DIR
from .server import CLAUDE, CONFIG, GIT, GITHUB, MERGEBOT

LOG_PATH = os.path.join(LOG_DIR, "cleanup.log")
DAY = 86400

log = logging.getLogger("goo.cleanup")


def _setup_logging() -> None:
    if log.handlers:  # loop() calls run() repeatedly — only wire handlers once
        return
    os.makedirs(LOG_DIR, exist_ok=True)
    log.setLevel(logging.INFO)
    stream = logging.StreamHandler(sys.stdout)
    stream.setFormatter(logging.Formatter("%(message)s"))
    log.addHandler(stream)
    rotating = logging.handlers.RotatingFileHandler(LOG_PATH, maxBytes=1_000_000, backupCount=3)
    rotating.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    log.addHandler(rotating)


def _notify(summary: str) -> None:
    try:
        subprocess.run(["notify-send", "goo cleanup", summary], timeout=5)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass


def _pr_is_empty(github: str, number: int) -> bool:
    """True if a PR never had any actual changes (0 changed files). Odoo's
    multi-repo bundle workflow opens a PR per touched repo even when a repo
    ends up needing no changes there — that empty PR gets closed rather than
    merged, since there was nothing to merge. An empty closed PR isn't a real
    blocker: there's no code in it a `merged` state would otherwise be
    protecting, so it's treated the same as that checkout having no PR at
    all. False (stay conservative — treat as a real, blocking PR) if this
    can't be confirmed."""
    r = effects.run(
        ["gh", "pr", "view", str(number), "--repo", github, "--json", "changedFiles"],
        quiet=True,
        timeout=15,
    )
    if r.returncode != 0:
        return False
    try:
        return json.loads(r.stdout).get("changedFiles") == 0
    except (json.JSONDecodeError, AttributeError):
        return False


def _merge_gate(ws: dict[str, Any], repo_map: dict[str, dict[str, Any]]) -> tuple[bool, str]:
    """(ok, reason): ok is True only once every checkout with a PR is merged
    (a checkout with no PR at all is ignored — e.g. a repo this change never
    touched, and so is one whose PR was closed empty — see _pr_is_empty);
    False (with the reason) if nothing has a PR yet, or anything that does
    isn't merged."""
    pairs = []
    for c in ws.get("checkouts", []):
        repo = repo_map.get(c.get("repo"))
        github = repo.get("github") if repo else None
        if github and c.get("branch"):
            pairs.append({"github": github, "branch": c["branch"]})
    if not pairs:
        return False, "no repo/github info for its checkouts"
    prs = GITHUB.prs_for_branches(pairs)
    pr_by_key = {(pr["github"], pr["branch"]): pr for pr in prs}
    # mergebot integrates a PR's commits itself (its own rebase/squash, run
    # outside GitHub's merge button) and then just closes the PR via the API —
    # so a mergebot-merged PR routinely reports GitHub state "closed", never
    # "merged". Mergebot's own page is the authoritative "was this actually
    # merged" signal; GitHub's state is only a fallback for a PR on a repo
    # mergebot doesn't track.
    mb_states, _details, forward_ports, unsupported = MERGEBOT.statuses(
        [{"github": pr["github"], "number": pr["number"]} for pr in prs]
    )
    has_any_pr = False
    merged_keys: list[str] = []
    for p in pairs:
        pr = pr_by_key.get((p["github"], p["branch"]))
        if not pr:
            continue
        has_any_pr = True
        mb_state = mb_states.get(f"{pr['github']}#{pr['number']}")
        merged = mb_state == "merged" if mb_state else pr["state"] == "merged"
        if merged:
            key = f"{pr['github']}#{pr['number']}"
            if key not in forward_ports and pr["github"] not in unsupported:
                # mergebot's page couldn't be read just now: the forward ports are
                # unknown, not absent
                return False, f"{key} forward ports unknown (mergebot unreachable)"
            merged_keys.append(key)
            continue
        if _pr_is_empty(pr["github"], pr["number"]):
            continue
        state = mb_state or pr["state"]
        return False, f"{p['branch']} ({p['github']}) PR is {state}, not merged"
    if not has_any_pr:
        return False, "no PR yet (WIP)"
    pending = _pending_forward_ports(merged_keys, forward_ports)
    if pending:
        return False, f"forward port not merged yet: {pending}"
    return True, "every checkout with a PR is merged, with all its forward ports"


def _pending_forward_ports(keys: list[str], forward_ports: dict[str, list[dict[str, Any]]]) -> str:
    """The first forward-port PR (or branch) of the merged PRs `keys` that isn't
    merged yet, "" when the whole chain is done. A branch row with no PR at all
    is a forward port fw-bot hasn't opened yet. Each forward-port PR's state is
    mergebot's own, like the source PR's."""
    pulls: list[dict[str, Any]] = []
    for key in keys:
        for row in forward_ports.get(key, []):
            row_pulls = [pull for cell in row["cells"] for pull in cell["pulls"]]
            if not row_pulls:
                return f"{row['branch']} has no PR yet"
            pulls.extend(row_pulls)
    states, _details, _fps, _unsupported = MERGEBOT.statuses(pulls)
    for pull in pulls:
        key = f"{pull['github']}#{pull['number']}"
        if states.get(key) != "merged":
            return f"{key} is {states.get(key) or 'unknown'}"
    return ""


def _safety_guard(ws: dict[str, Any], repo_map: dict[str, dict[str, Any]]) -> str | None:
    """None if clean; else a reason string to skip on. Only checks for
    uncommitted work — NOT "is HEAD reachable from a remote ref"
    (git_service.branches' head_pushed): _merge_gate already confirmed the PR
    merged before this runs, and mergebot integrates by rebase/squash, so the
    local branch's own commits are expected to never match anything reachable
    upstream even freshly fetched. Treating that mismatch as "unpushed" would
    permanently block cleanup on every mergebot-merged branch."""
    repos = []
    for c in ws.get("checkouts", []):
        repo = repo_map.get(c.get("repo"))
        if not repo:
            continue
        repos.append(
            {
                "id": c["repo"],
                "path": f"{ws['worktree']['dir']}/{c['repo']}",
                "pull_remote": repo.get("pull_remote"),
            }
        )
    for entry in GIT.branches(repos):
        if entry.get("error"):
            return f"{entry['id']}: {entry['error']}"
        if entry.get("dirty"):
            return f"{entry['id']}: uncommitted changes"
    return None


def _delete(
    ws: dict[str, Any],
    repo_map: dict[str, dict[str, Any]],
    config: dict[str, Any],
    dry_run: bool,
) -> None:
    ws_dir = ws["worktree"]["dir"]
    db = ws.get("db")
    for c in ws.get("checkouts", []):
        repo = repo_map.get(c.get("repo"))
        if not repo:
            continue
        main_path = os.path.expanduser(repo["path"])
        worktree_path = f"{ws_dir}/{c['repo']}"
        if dry_run:
            log.info(f"  [dry-run] would remove worktree + branch: {worktree_path} ({c['branch']})")
            continue
        # a detached (review) worktree never held the branch: if it exists locally,
        # it's the user's own
        detached = GIT.is_detached(worktree_path)
        ok, error = GIT.worktree_remove(main_path, worktree_path, repo=c["repo"])
        if not ok:
            log.info(f"  worktree_remove {worktree_path} failed: {error}")
        if detached:
            continue
        # local only, never the remote -- always recoverable there if this
        # cleanup ever gets something wrong
        ok, error, _remote_error = GIT.delete_branch(main_path, c["branch"], delete_remote=False)
        if not ok:
            log.info(f"  delete_branch {c['branch']} in {main_path} failed: {error}")

    if db:
        if dry_run:
            log.info(f"  [dry-run] would drop database + filestore: {db}")
        else:
            # plain dropdb, not a docker-exec or similar -- relies on the same
            # PG* connection env vars server.main() already seeds from
            # db_user/db_host/db_port, so this works the same way goo's own
            # database queries do, whatever kind of Postgres setup it is
            db_user = config.get("db_user") or "odoo"
            try:
                r = subprocess.run(
                    ["dropdb", "-U", db_user, "--if-exists", db],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if r.returncode != 0:
                    log.info(f"  dropdb {db} failed (may never have run): {r.stderr.strip()}")
            except (FileNotFoundError, subprocess.TimeoutExpired) as e:
                log.info(f"  dropdb {db} failed: {e}")
            filestore = config.get("filestore")
            if filestore:
                effects.remove_tree(os.path.join(os.path.expanduser(filestore), db))

    if dry_run:
        log.info(f"  [dry-run] would remove directory: {ws_dir}")
    else:
        effects.remove_tree(ws_dir)
        # mirrors /api/workspace/remove's own forget() call — drops any Claude
        # conversation for this workspace and any review .md persisted for it
        # (see server.ClaudeManager.forget), so a review task's markdown doesn't
        # outlive the worktree it was written for.
        CLAUDE.forget(ws["id"])


def run(dry_run: bool = False) -> None:
    _setup_logging()
    snapshot = CONFIG.get()
    config = snapshot.get("config") or {}
    rev = snapshot.get("rev", 0)
    repo_map = {r["id"]: r for r in config.get("repos", []) if r.get("id")}
    workspaces = [w for w in (config.get("workspaces") or []) if w.get("location") == "worktree"]

    all_workspaces = config.get("workspaces") or []
    children: dict[str, list[dict[str, Any]]] = {}
    for w in all_workspaces:
        if w.get("parent"):
            children.setdefault(w["parent"], []).append(w)
    # a workspace's own verdict, computed once: (why it's done | "", why it's not | "",
    # safety-guard failure | "")
    verdicts: dict[str, tuple[str, str, str]] = {}

    def verdict(ws: dict[str, Any]) -> tuple[str, str, str]:
        if ws["id"] not in verdicts:
            if ws.get("location") != "worktree":
                verdicts[ws["id"]] = ("", "not a worktree workspace", "")
            else:
                ok, reason = _merge_gate(ws, repo_map)
                guard = (_safety_guard(ws, repo_map) or "") if ok else ""
                verdicts[ws["id"]] = (reason, "", guard) if ok else ("", reason, "")
        return verdicts[ws["id"]]

    def pending_descendant(ws: dict[str, Any], seen: frozenset[str] = frozenset()) -> str:
        """Name of the first sub-workspace (any depth) that still has work to do."""
        for child in children.get(ws["id"], []):
            if child["id"] in seen or child["id"] == ws["id"]:
                continue  # a parent cycle in the config
            reason, _not_done, guard = verdict(child)
            if not reason or guard:
                return child.get("name") or child["id"]
            nested = pending_descendant(child, seen | {ws["id"]})
            if nested:
                return nested
        return ""

    deleted_ids: list[str] = []
    deleted_names: list[str] = []
    warned: list[str] = []
    for ws in workspaces:
        name = ws.get("name") or ws.get("id")
        reason, not_done, guard = verdict(ws)
        if not_done:
            log.info(f"skip {name}: {not_done}")
            continue
        if guard:
            log.info(f"skip {name}: safety guard — {guard}")
            warned.append(f"{name}: {guard}")
            continue
        pending = pending_descendant(ws)
        if pending:
            log.info(f"skip {name}: sub-workspace {pending} is not done")
            continue
        log.info(f"deleting {name}: {reason}")
        _delete(ws, repo_map, config, dry_run)
        deleted_ids.append(ws["id"])
        deleted_names.append(name)

    if deleted_ids and not dry_run:
        for attempt in range(3):
            kept = [w for w in (config.get("workspaces") or []) if w.get("id") not in deleted_ids]
            ok, result = CONFIG.save(rev, config={**config, "workspaces": kept})
            if ok:
                break
            if result.get("conflict") and attempt < 2:
                rev = result.get("rev", rev)
                config = result.get("config") or config
                continue
            log.info(f"warning: config write failed after deleting {deleted_names}: {result}")

    if deleted_names or warned:
        parts = []
        if deleted_names:
            parts.append(f"deleted {len(deleted_names)}: {', '.join(deleted_names)}")
        if warned:
            parts.append(f"skipped {len(warned)} (needs attention): {', '.join(warned)}")
        _notify("; ".join(parts))


def loop() -> None:
    """Run the cleanup at startup and then every 24h, for as long as this goo
    process stays up, but only when cleanup_enabled is on (checked fresh each
    time, so flipping it in the Config screen takes effect on the next tick
    without a restart). A failed run is logged, never takes the server down."""
    while True:
        try:
            config = CONFIG.get()["config"] or {}
            if config.get("cleanup_enabled"):
                run()
        except Exception as e:
            log.error(f"cleanup run failed: {e}")
        time.sleep(DAY)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    run(dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
