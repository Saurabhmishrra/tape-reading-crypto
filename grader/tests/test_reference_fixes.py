import json
import unittest
from pathlib import Path

from grader.reference import to_rows, wrong_side_cluster
from grader.stats import scorecard

ROOT = Path(__file__).resolve().parents[2]


def raw(i, name, side, placebo=0, parent=None, typ="stop_cluster"):
    return {"id": i, "ts_open": 1_795_000_000_000, "coin": "BTC", "placebo": placebo, "parent_id": parent,
            "level_type": typ, "subtype": "everyone", "side": side, "level_px": 100.0, "open_px": 100.0,
            "size_usd": 5e6, "size_bucket": None, "status": "closed", "touched": 1, "label": "swept",
            "t_label_s": 10, "swept": 1, "t_swept_s": 0, "name": name}


class WrongSideClusterTest(unittest.TestCase):
    def test_rule(self):
        self.assertTrue(wrong_side_cluster(raw(1, "HL long stop cluster (everyone)", "resistance")))
        self.assertTrue(wrong_side_cluster(raw(1, "HL short flow cluster (pnl)", "support", typ="forced_flow")))
        self.assertFalse(wrong_side_cluster(raw(1, "HL long stop cluster (everyone)", "support")))
        self.assertFalse(wrong_side_cluster(raw(1, "HL short stop cluster (everyone)", "resistance")))
        self.assertFalse(wrong_side_cluster(raw(1, "HL long stop cluster (everyone)", "resistance", placebo=1, parent=2)))
        self.assertFalse(wrong_side_cluster(raw(1, "HL long tp cluster", "resistance", typ="tp_cluster")))

    def test_wrong_side_real_and_its_placebos_are_dropped(self):
        rows, dropped, _ = to_rows([
            raw(1, "HL long stop cluster (everyone)", "resistance"),
            raw(2, "stop", "resistance", placebo=1, parent=1),
            raw(3, "stop", "resistance", placebo=1, parent=1),
            raw(4, "HL long stop cluster (everyone)", "support"),
            raw(5, "stop", "support", placebo=1, parent=4),
        ])
        self.assertEqual(sorted(r["id"] for r in rows), ["4", "5"])
        self.assertEqual(dropped["wrong-side cluster"], 1)
        self.assertEqual(dropped["wrong-side cluster placebo"], 2)


class PulledWallTest(unittest.TestCase):
    def test_shared_vector(self):
        v = json.loads((ROOT / "contract" / "fixtures" / "pulled_wall_rows.json").read_text())
        sc = scorecard(v["rows"], v["now"], window_days=28, source="tape_reader")
        got = {r["coin"]: r for r in sc["rows"] if r["side"] == "*" and r["bucket"] == "*"}
        for want in v["expected"]:
            for k, x in want.items():
                if isinstance(x, float):
                    self.assertAlmostEqual(got[want["coin"]][k], x, msg=k)
                else:
                    self.assertEqual(got[want["coin"]][k], x, msg=k)

    def test_pulled_pairs_are_left_out_but_counted_in_pulled_share(self):
        v = json.loads((ROOT / "contract" / "fixtures" / "pulled_wall_rows.json").read_text())
        sc = scorecard(v["rows"], v["now"], window_days=28, source="tape_reader")
        btc = next(r for r in sc["rows"] if r["coin"] == "BTC" and r["side"] == r["bucket"] == "*" or False)
        self.assertEqual(btc["n"], 4)
        self.assertAlmostEqual(btc["pulled_share"], 2 / 6, places=5)

    def test_all_pulled_group_does_not_crash(self):
        v = json.loads((ROOT / "contract" / "fixtures" / "pulled_wall_rows.json").read_text())
        sc = scorecard(v["rows"], v["now"], window_days=28, source="grader")
        eth = next(r for r in sc["rows"] if r["coin"] == "ETH")
        self.assertEqual((eth["n"], eth["verdict"], eth["confirmed"], eth["pulled_share"]), (0, "too_few", False, 1.0))


if __name__ == "__main__":
    unittest.main()
