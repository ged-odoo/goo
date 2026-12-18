"""Fetching a PR head with real git: github.com's HTTPS side answers 401 (a private
repo on a machine with no HTTPS credentials) while its SSH side is a local bare repo
holding refs/pull/<n>/head. Both URLs are redirected with `url.<base>.insteadOf`."""

import http.server
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

from backend import effects, services


class _Unauthorized(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="github"')
        self.end_headers()

    def log_message(self, *args):
        pass


class PrFetchOverSshTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Unauthorized)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        remote_root = os.path.join(self.tmp, "remote")
        gitconfig = os.path.join(self.tmp, "gitconfig")
        with open(gitconfig, "w") as f:
            f.write(
                f'[url "http://127.0.0.1:{server.server_port}/"]\n'
                "\tinsteadOf = https://github.com/\n"
                f'[url "{remote_root}/"]\n'
                "\tinsteadOf = git@github.com:\n"
            )
        env = {
            "GIT_CONFIG_GLOBAL": gitconfig,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)

        bare = os.path.join(remote_root, "odoo", "enterprise.git")
        os.makedirs(bare)
        self.git(bare, "init", "-q", "--bare")
        work = os.path.join(self.tmp, "work")
        os.makedirs(work)
        self.git(work, "init", "-q")
        with open(os.path.join(work, "f"), "w") as f:
            f.write("x")
        self.git(work, "add", "f")
        self.git(work, "commit", "-q", "-m", "pr head")
        self.pr_head = self.git(work, "rev-parse", "HEAD")
        self.git(work, "push", "-q", bare, "HEAD:refs/pull/5/head")

        self.local = os.path.join(self.tmp, "local")
        os.makedirs(self.local)
        self.git(self.local, "init", "-q")
        self.svc = services.GitService(effects)

    def git(self, cwd, *args):
        return subprocess.run(
            ["git", "-C", cwd, *args], check=True, capture_output=True, text=True
        ).stdout.strip()

    def test_failure_is_reported_when_the_ssh_retry_fails_too(self):
        ok, error, _ = self.svc.fetch_pr_head(self.local, "odoo/missing", 5, "pr")
        self.assertFalse(ok)
        self.assertTrue(error)
        self.assertNotIn("pr", self.git(self.local, "branch", "--list").split())

    def test_fetch_pr_head_creates_the_branch_through_ssh(self):
        ok, error, _ = self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "pr")
        self.assertEqual((ok, error), (True, None))
        self.assertEqual(self.git(self.local, "rev-parse", "pr"), self.pr_head)

    def test_a_pr_branch_is_deleted_once_its_commits_are_all_on_the_pr(self):
        def branches():
            return self.git(self.local, "branch", "--list", "--format=%(refname:short)")

        def delete():
            return self.svc.delete_pr_branch(self.local, "odoo/enterprise", 5, "pr")

        self.assertEqual(delete(), (False, None))  # no such branch
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "pr")
        mine = self.git(self.local, "commit-tree", "pr^{tree}", "-p", "pr", "-m", "mine")
        self.git(self.local, "branch", "-f", "pr", mine)
        self.assertEqual(delete(), (False, "1 commit not on odoo/enterprise#5"))
        self.assertEqual(branches(), "pr")
        self.git(self.local, "branch", "-f", "pr", self.pr_head)
        self.assertEqual(delete(), (True, None))
        self.assertEqual(branches(), "")

    def test_a_pr_branch_in_use_or_unverifiable_is_kept(self):
        self.busy_pr_branch()
        for number in (5, 404):  # checked out in a worktree; no such PR to compare with
            deleted, reason = self.svc.delete_pr_branch(self.local, "odoo/enterprise", number, "pr")
            self.assertFalse(deleted)
            self.assertTrue(reason)
        self.assertEqual(self.git(self.local, "rev-parse", "pr"), self.pr_head)

    def test_a_base_branch_is_never_deleted_as_a_pr_branch(self):
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "18.0")
        self.assertEqual(
            self.svc.delete_pr_branch(self.local, "odoo/enterprise", 5, "18.0"), (False, None)
        )
        self.assertEqual(self.git(self.local, "rev-parse", "18.0"), self.pr_head)

    def busy_pr_branch(self):
        """Branch "pr" at PR #5's head, checked out in a worktree of self.local; PR #6
        is one commit on top of it. Returns (worktree path, PR #6's head)."""
        work = os.path.join(self.tmp, "work")
        with open(os.path.join(work, "f"), "w") as f:
            f.write("y")
        self.git(work, "commit", "-q", "-am", "pr update")
        bare = os.path.join(self.tmp, "remote", "odoo", "enterprise.git")
        self.git(work, "push", "-q", bare, "HEAD:refs/pull/6/head")
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "pr")
        wt = os.path.join(self.tmp, "busy")
        self.git(self.local, "worktree", "add", "-q", wt, "pr")
        return wt, self.git(work, "rev-parse", "HEAD")

    def test_a_branch_busy_in_a_worktree_is_fast_forwarded_there(self):
        wt, head = self.busy_pr_branch()
        ok, error, _ = self.svc.fetch_pr_head(self.local, "odoo/enterprise", 6, "pr")
        self.assertEqual((ok, error), (True, None))
        self.assertEqual(self.git(wt, "rev-parse", "HEAD"), head)

    def test_a_busy_branch_with_its_own_commits_is_left_alone(self):
        wt, _ = self.busy_pr_branch()
        self.git(wt, "commit", "-q", "--allow-empty", "-m", "mine")
        mine = self.git(wt, "rev-parse", "HEAD")
        ok, error, _ = self.svc.fetch_pr_head(self.local, "odoo/enterprise", 6, "pr")
        self.assertFalse(ok)
        self.assertEqual(error, f"pr is checked out at {wt} with commits not on PR #6")
        self.assertEqual(self.git(wt, "rev-parse", "HEAD"), mine)

    def test_a_busy_branch_with_uncommitted_changes_is_left_alone(self):
        wt, _ = self.busy_pr_branch()
        with open(os.path.join(wt, "f"), "w") as f:
            f.write("wip")
        ok, error, _ = self.svc.fetch_pr_head(self.local, "odoo/enterprise", 6, "pr")
        self.assertFalse(ok)
        self.assertEqual(error, f"pr is checked out at {wt} with uncommitted changes")
        self.assertEqual(self.git(wt, "rev-parse", "HEAD"), self.pr_head)
        with open(os.path.join(wt, "f")) as f:
            self.assertEqual(f.read(), "wip")

    def test_fetch_pr_commit_leaves_the_local_branches_alone(self):
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "pr")
        self.assertEqual(
            self.svc.fetch_pr_commit(self.local, "odoo/enterprise", 5), (self.pr_head, None)
        )
        self.assertEqual(
            self.git(self.local, "branch", "--list", "--format=%(refname:short)"), "pr"
        )
        sha, error = self.svc.fetch_pr_commit(self.local, "odoo/enterprise", 404)
        self.assertIsNone(sha)
        self.assertTrue(error)

    def test_a_detached_worktree_leaves_the_branch_free(self):
        # the user's own branch of that name has a commit which isn't on the PR
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "pr")
        mine = self.git(self.local, "commit-tree", "pr^{tree}", "-p", "pr", "-m", "mine")
        self.git(self.local, "branch", "-f", "pr", mine)
        sha, _ = self.svc.fetch_pr_commit(self.local, "odoo/enterprise", 5)
        review = os.path.join(self.tmp, "review")
        ok, error = self.svc.worktree_add(
            self.local, review, "pr", start_point=sha, fresh_start=True, detach=True
        )
        self.assertEqual((ok, error), (True, None))
        self.assertTrue(self.svc.is_detached(review))
        self.assertEqual(self.git(review, "rev-parse", "HEAD"), self.pr_head)
        self.assertEqual(self.git(self.local, "rev-parse", "pr"), mine)
        # the branch can be checked out elsewhere
        ok, error = self.svc.worktree_add(self.local, os.path.join(self.tmp, "own"), "pr")
        self.assertEqual((ok, error), (True, None))

    def test_a_detached_worktree_forked_off_a_base_creates_no_branch(self):
        self.svc.fetch_pr_head(self.local, "odoo/enterprise", 5, "18.0")
        self.git(self.local, "remote", "add", "origin", self.local)
        review = os.path.join(self.tmp, "review")
        ok, error = self.svc.worktree_add(
            self.local, review, "18.0-x", new_branch=True, start_point="18.0",
            fresh_start=True, detach=True,
        )  # fmt: skip
        self.assertEqual((ok, error), (True, None))
        self.assertEqual(self.git(review, "rev-parse", "HEAD"), self.pr_head)
        self.assertEqual(
            self.git(self.local, "branch", "--list", "--format=%(refname:short)", "18.0*"), "18.0"
        )

    def test_is_detached_is_false_on_a_branch_or_without_a_repo(self):
        self.assertFalse(self.svc.is_detached(os.path.join(self.tmp, "work")))
        self.assertFalse(self.svc.is_detached(os.path.join(self.tmp, "nowhere")))

    def test_syncing_a_detached_worktree_moves_no_branch(self):
        wt, head = self.busy_pr_branch()
        review = os.path.join(self.tmp, "review")
        self.svc.worktree_add(self.local, review, "pr", start_point=self.pr_head, detach=True)
        ok, error = self.svc.sync_pr_worktree(review, "odoo/enterprise", 6)
        self.assertEqual((ok, error), (True, None))
        self.assertEqual(self.git(review, "rev-parse", "HEAD"), head)
        self.assertEqual(self.git(self.local, "rev-parse", "pr"), self.pr_head)

    def test_sync_pr_worktree_resets_onto_the_pr_head_through_ssh(self):
        ok, error = self.svc.sync_pr_worktree(self.local, "odoo/enterprise", 5)
        self.assertEqual((ok, error), (True, None))
        self.assertEqual(self.git(self.local, "rev-parse", "HEAD"), self.pr_head)
