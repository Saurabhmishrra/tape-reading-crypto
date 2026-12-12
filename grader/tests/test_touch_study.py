import unittest
from grader.tools.touch_study import VENUE, study


class TouchStudyTests(unittest.TestCase):
    def setUp(self):
        self.rows = [dict(close_ms=3660000, open_ms=0, status="closed", coin="BTC", type="round",
                          reaction={"touch_ms": 60000}, parent_id="v2:x" if i else None,
                          id=f"v2:x{i}" if i else "v2:x", placebo=bool(i), level=100, side="support")
                     for i in range(4)]
        self.events = [dict(kind="book", at=t, book=dict(kind="snapshot", venue=VENUE, coin="BTC", t=t,
                           precision="native", bids=[[99.99, 1]], asks=[[100.01, 1]])) for t in range(60000, 93000, 250)]
        for t, px in ((60500, 100), (61000, 100.1), (63000, 99.8)):
            self.events.append(dict(kind="trade", at=t, trade=dict(t=t, coin="BTC", px=px, venue=VENUE)))
        self.events.sort(key=lambda e: e["at"])

    def test_round_trip_costs_and_matched_windows(self):
        result = study(self.rows, [self.events, self.events], 4000000)
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["seconds"][1]["mfe_bp"]["real"], 10)
        self.assertEqual(result["seconds"][5]["mae_bp"]["control"], 20)
        self.assertLess(result["seconds"][30]["net_bp"]["real"], -13)
        self.assertEqual(result["seconds"][30]["net_bp"]["gap"], 0)

    def test_holdout_boundary_missing_control_and_gap(self):
        self.assertEqual(study(self.rows, [self.events], 3660000)["eligible"], 0)
        self.assertEqual(study(self.rows[:-1], [self.events], 4000000)["matched"], 0)
        self.events[20] = dict(kind="boundary", venue=VENUE, at=self.events[20]["at"])
        self.assertEqual(study(self.rows, [self.events], 4000000)["matched"], 0)
