import json
from pathlib import Path
import unittest

from grader.health import assess

FIXTURES = Path(__file__).resolve().parents[2] / "contract" / "fixtures"


class HealthTests(unittest.TestCase):
    def setUp(self):
        self.bundle = {"version": 1, **{key: json.loads((FIXTURES / f"{name}.json").read_text())
                                      for key, name in (("levels", "levels_latest"), ("meta", "meta"), ("scorecard", "scorecard"))}}
        self.meta = self.bundle["meta"]
        self.now = self.meta["run_ended_ms"]
        self.meta["watermark_ms"] = self.now - 60_000  # last candle closed exactly at run end
        self.bundle["run_ms"] = self.bundle["scorecard"]["generated_ms"] = self.meta["run_started_ms"]
        self.bundle["levels"]["generated_ms"] = self.now

    def test_checks_publication_and_both_coins_watermark_age(self):
        self.assertEqual(assess(self.bundle, self.now)["status"], "ok")
        self.meta["watermark_ms"] -= 20 * 60_000
        self.assertEqual(assess(self.bundle, self.now)["status"], "stale")

    def test_watermark_must_have_closed_by_run_end(self):
        self.assertEqual(assess(self.bundle, self.now)["status"], "ok")
        self.meta["watermark_ms"] = self.meta["run_ended_ms"]
        with self.assertRaisesRegex(ValueError, "had not closed"):
            assess(self.bundle, self.now)

    def test_rejects_different_revisions(self):
        self.bundle["scorecard"]["generated_ms"] -= 60_000
        with self.assertRaisesRegex(ValueError, "different grading runs"):
            assess(self.bundle, self.now)
