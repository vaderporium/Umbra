"""Code map tests. graphify itself is faked, so these run without it."""
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice_server"))
import code_map  # noqa: E402


class CodeMapTest(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.mapped, self.plain = os.path.join(d.name, "mapped"), os.path.join(d.name, "plain")
        os.makedirs(os.path.join(self.mapped, "graphify-out"))
        os.makedirs(self.plain)
        open(os.path.join(self.mapped, "graphify-out", "graph.json"), "w").close()
        p = mock.patch.dict(os.environ, UMBRA_GRAPHIFY="graphify", UMBRA_CODE_MAPS="%s; %s" % (self.mapped, self.plain))
        p.start()
        self.addCleanup(p.stop)

    def look(self, out="", code=0, maps=None, **args):
        done = subprocess.CompletedProcess([], code, stdout=out, stderr="")
        with mock.patch.object(code_map.subprocess, "run", return_value=done) as run:
            return code_map.look_up(maps or [self.mapped], args), run

    def test_only_folders_with_a_map_count(self):
        self.assertEqual(code_map.folders(), [self.mapped])

    def test_no_maps_without_graphify(self):
        with mock.patch.object(code_map, "_program", return_value=None):
            self.assertEqual(code_map.folders(), [])

    def test_lookup_runs_in_the_project(self):
        (text, ok), run = self.look("a.py:1  def x():", action="def", name="x")
        self.assertEqual((text, ok), ("a.py:1  def x():", True))
        self.assertEqual(run.call_args.args[0][:3], ["graphify", "def", "x"])
        self.assertEqual(run.call_args.kwargs["cwd"], self.mapped)

    def test_options_and_other_folders_are_refused(self):
        for args in ({"action": "def", "name": "--graph=x"}, {"action": "update", "name": "x"},
                     {"action": "def", "name": "x", "project": self.plain}, {"action": "def"}):
            (_, ok), run = self.look(**args)
            self.assertFalse(ok)
            run.assert_not_called()

    def test_project_is_needed_when_there_are_several(self):
        self.assertFalse(self.look(maps=[self.mapped, self.plain], action="def", name="x")[0][1])

    def test_long_answers_are_cut_and_failures_reported(self):
        text = self.look("line\n" * 5000, action="search", name="x")[0][0]
        self.assertLess(len(text), code_map.MAX_CHARS + 100)
        self.assertFalse(self.look("boom", code=1, action="def", name="x")[0][1])


if __name__ == "__main__":
    unittest.main()
