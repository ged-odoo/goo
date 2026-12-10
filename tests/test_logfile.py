import io
import os
import sys
import tempfile
import unittest
from unittest import mock

from backend import logfile


class TeeOutputTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = os.path.join(tmp.name, "state", "goo.log")
        self.out, self.err = io.StringIO(), io.StringIO()
        for name, stream in (("stdout", self.out), ("stderr", self.err)):
            p = mock.patch.object(sys, name, stream)
            p.start()
            self.addCleanup(p.stop)

    def read_log(self):
        with open(self.path) as f:
            return f.read()

    def test_output_reaches_both_the_terminal_and_the_log(self):
        logfile.tee_output(self.path)
        print("[goo] hello")
        print("[goo] oops", file=sys.stderr)
        self.assertEqual(self.out.getvalue(), "[goo] hello\n")
        self.assertEqual(self.err.getvalue(), "[goo] oops\n")
        log = self.read_log()
        self.assertIn("goo started", log)
        self.assertTrue(log.endswith("[goo] hello\n[goo] oops\n"))

    def test_restarts_append_to_the_log(self):
        logfile.tee_output(self.path)
        print("first run")
        logfile.tee_output(self.path)
        self.assertIn("first run", self.read_log())

    def test_an_oversized_log_is_rotated_once(self):
        os.makedirs(os.path.dirname(self.path))
        with open(self.path, "w") as f:
            f.write("old\n")
        with mock.patch.object(logfile, "MAX_BYTES", 2):
            logfile.tee_output(self.path)
        print("new")
        with open(self.path + ".1") as f:
            self.assertEqual(f.read(), "old\n")
        self.assertNotIn("old", self.read_log())
        self.assertIn("new", self.read_log())


if __name__ == "__main__":
    unittest.main()
