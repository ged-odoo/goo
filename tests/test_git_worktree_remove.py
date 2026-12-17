"""Removing a workspace's worktree, against a real git repo in a temp dir."""

import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from backend import effects, services


class WorktreeRemoveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        env = {
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.main = os.path.join(self.tmp, "main")
        self.wt = os.path.join(self.tmp, "ws", "community")
        self.git("init", "-q", self.main)
        self.git("-C", self.main, "commit", "-q", "--allow-empty", "-m", "first")
        self.git("-C", self.main, "worktree", "add", "-q", "-b", "16.0", self.wt)
        self.svc = services.GitService(effects)

    def git(self, *args):
        return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout

    def worktrees(self):
        return self.git("-C", self.main, "worktree", "list", "--porcelain")

    def test_removes_the_worktree(self):
        self.assertEqual(self.svc.worktree_remove(self.main, self.wt), (True, None))
        self.assertFalse(os.path.exists(self.wt))
        self.assertNotIn(self.wt, self.worktrees())

    def test_a_worktree_whose_directory_is_gone_is_forgotten(self):
        shutil.rmtree(os.path.join(self.tmp, "ws"))
        self.assertEqual(self.svc.worktree_remove(self.main, self.wt), (True, None))
        self.assertNotIn(self.wt, self.worktrees())
        # the branch is free again: a new worktree can check it out at the same path
        self.git("-C", self.main, "worktree", "add", "-q", self.wt, "16.0")

    def test_a_worktree_git_already_forgot_is_removed(self):
        shutil.rmtree(os.path.join(self.tmp, "ws"))
        self.git("-C", self.main, "worktree", "prune")
        self.assertEqual(self.svc.worktree_remove(self.main, self.wt), (True, None))


if __name__ == "__main__":
    unittest.main()
