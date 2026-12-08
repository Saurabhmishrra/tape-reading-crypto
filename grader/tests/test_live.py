import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest

from grader import store
from grader.live import publish_minute
from grader.run import run
from grader.tests.test_run import FakeClient, discover


class LiveGraderTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = (int(time.time() // 60) - 1) * 60_000 + 3000
        self.grade(self.root / "a", self.now - 60_000, 55)
        (self.root / "current").symlink_to("a")

    @staticmethod
    def grade(path, now, budget, **kwargs):
        return run(path, now, budget, FakeClient(), discover, seed=lambda: [], live=True)

    def test_restarts_and_duplicate_ticks_reuse_published_state(self):
        meta = publish_minute(self.root, self.now, self.grade)
        self.assertEqual(meta["candles_processed"], 2)
        self.assertEqual((self.root / "current").readlink(), Path("b"))
        self.assertIsNone(publish_minute(self.root, self.now, self.grade))
        later = publish_minute(self.root, self.now + 60_000, self.grade)
        self.assertEqual(later["watermark_ms"], meta["watermark_ms"] + 60_000)
        self.assertEqual((self.root / "current").readlink(), Path("a"))

    def test_failure_cannot_publish_partial_files_or_advance_the_saved_state(self):
        current = self.root / "current"
        before = {p.relative_to(current): p.read_bytes() for p in current.rglob("*") if p.is_file()}

        def abort(stage, *args, **kwargs):
            store.save_meta(stage, {"errors": ["candles unavailable"]})
            return json.loads((stage / "meta.json").read_bytes())

        with self.assertRaisesRegex(ValueError, "incomplete"):
            publish_minute(self.root, self.now, abort)
        self.assertEqual(current.readlink(), Path("a"))
        self.assertEqual(before, {p.relative_to(current): p.read_bytes() for p in current.rglob("*") if p.is_file()})
        self.assertEqual(publish_minute(self.root, self.now, self.grade)["candles_processed"], 2)
