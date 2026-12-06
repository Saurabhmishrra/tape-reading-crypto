import json
from pathlib import Path
import unittest

from grader.stats import confirm, row_key

VECTORS = Path(__file__).resolve().parents[2] / "contract" / "fixtures" / "confirmation_vectors.json"


class ConfirmationVectorTests(unittest.TestCase):
    def test_confirmation_vectors(self):
        cases = json.loads(VECTORS.read_text())
        self.assertGreaterEqual(len(cases), 5)
        for case in cases:
            with self.subTest(case["name"]):
                rows = confirm([dict(r) for r in case["rows"]], case["blocks"])
                self.assertEqual(len(rows), len(case["expected"]))
                for row, want in zip(rows, case["expected"]):
                    for key, value in want.items():
                        self.assertEqual(row[key], value, (key, row_key(row)))

    def test_every_row_gets_both_flags(self):
        rows = confirm([{"coin": "BTC", "type": "round", "scope": None, "side": "*", "bucket": "all", "n": 5}], {})
        self.assertEqual((rows[0]["exploratory"], rows[0]["confirmed"]), (False, False))


if __name__ == "__main__":
    unittest.main()
