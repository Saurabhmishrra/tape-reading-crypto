import json
from pathlib import Path
import unittest

from grader.stats import bootstrap


class SharedStatsTests(unittest.TestCase):
    def test_typescript_and_python_contract_vectors(self):
        root = Path(__file__).resolve().parents[2]
        for v in json.loads((root / "contract" / "fixtures" / "stats_vectors.json").read_text()):
            with self.subTest(v["name"]):
                result = bootstrap([(p["block"], p["d"], {}) for p in v["pairs"]])
                for key, expected in v["expected"].items():
                    if isinstance(expected, float):
                        self.assertAlmostEqual(result[key], expected)
                    else:
                        self.assertEqual(result[key], expected)
