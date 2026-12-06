import json
from pathlib import Path
import unittest

from grader.stats import confirm, row_key, t_sf

T_VECTORS = Path(__file__).resolve().parents[2] / "contract" / "fixtures" / "t_sf_vectors.json"
VECTORS = Path(__file__).resolve().parents[2] / "contract" / "fixtures" / "confirmation_vectors.json"


class ConfirmationVectorTests(unittest.TestCase):
    def test_confirmation_vectors(self):
        fixture = json.loads(VECTORS.read_text())
        self.assertIn("RNG", fixture["comment"])
        cases = fixture["cases"]
        self.assertGreaterEqual(len(cases), 5)
        for case in cases:
            with self.subTest(case["name"]):
                size = case.get("family_size") or len(case["rows"])
                rows = []
                for i in range(0, len(case["rows"]), size):
                    rows += confirm([dict(r) for r in case["rows"][i:i + size]], case["blocks"])
                if "max_confirmed_total" in case:
                    self.assertLessEqual(sum(r["confirmed"] for r in rows), case["max_confirmed_total"])
                if "expected_exploratory_count_range" in case:
                    lo, hi = case["expected_exploratory_count_range"]
                    self.assertTrue(lo <= sum(r["exploratory"] for r in rows) <= hi)
                self.assertEqual(len(rows), len(case["rows"]))
                for row, want in zip(rows, case["expected"]):
                    for key, value in want.items():
                        self.assertEqual(row[key], value, (key, row_key(row)))

    def test_t_cdf_vectors(self):
        for v in json.loads(T_VECTORS.read_text()):
            self.assertAlmostEqual(t_sf(v["t"], v["df"]), v["p"], places=9, msg=str(v))

    def test_fewer_than_five_heldout_blocks_never_confirm(self):
        rows = [{"coin": "BTC", "type": "round", "scope": None, "side": "*", "bucket": "all", "n": 100}]
        blocks = {row_key(rows[0]): [[i, 2.0 + (i % 2) * .5, 5] for i in range(16)]}  # 16 blocks -> 5 held out
        self.assertEqual(confirm([dict(rows[0])], blocks)[0]["confirmed"], True)
        blocks = {row_key(rows[0]): [[i, 0.4 * 5 + (i % 2) * .1, 5] for i in range(13)]}  # 13 blocks -> 4 held out
        out = confirm([dict(rows[0])], blocks)[0]
        self.assertEqual((out["exploratory"], out["confirmed"]), (True, False))

    def test_every_row_gets_both_flags(self):
        rows = confirm([{"coin": "BTC", "type": "round", "scope": None, "side": "*", "bucket": "all", "n": 5}], {})
        self.assertEqual((rows[0]["exploratory"], rows[0]["confirmed"]), (False, False))


if __name__ == "__main__":
    unittest.main()
