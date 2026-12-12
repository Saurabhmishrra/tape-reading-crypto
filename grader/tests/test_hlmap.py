import unittest

from grader.hlmap import build_clusters, classify_orders, coverage, parse_positions


class HyperliquidMapTests(unittest.TestCase):
    def test_parse_positions_and_size_orders(self):
        response = {"assetPositions": [{"position": {"coin": "BTC", "szi": "2",
                    "entryPx": "47000", "liquidationPx": "45000", "positionValue": "94000"}}]}
        positions = parse_positions(response)
        self.assertEqual(positions, {"BTC": (2, 47000, 45000, 94000)})
        stop = {"coin": "BTC", "isTrigger": True, "orderType": "Stop Market", "side": "A",
                "triggerPx": "46000", "sz": "3", "reduceOnly": True}
        orders = classify_orders([stop, dict(stop, sz="0", isPositionTpsl=True),
                                 dict(stop, side="B", orderType="Take Profit"),
                                 dict(stop, side="B", sz="0"), dict(stop, children=[{}])], positions)
        self.assertEqual([(o["kind"], o["side"], o["sz"]) for o in orders],
                         [("stop", "long", 2), ("stop", "long", 2)])
        self.assertEqual(classify_orders([dict(stop, reduceOnly=False), dict(stop, reduceOnly=None)], positions), [])
        self.assertEqual(classify_orders([dict(stop, side="B")], positions), [])
        self.assertEqual(classify_orders([dict(stop, reduceOnly=False, isPositionTpsl=True, sz="0")], positions)[0]["sz"], 2)

    def test_entry_or_reversed_position_is_absent_from_both_maps(self):
        from grader.hlmap import build_map
        stop = dict(coin="BTC", kind="stop", side="long", px=49000, usd=20e6)
        for positions, order in [({}, stop), ({"BTC": (-500, 50_000, None, 25e6)}, stop),
                                 ({"BTC": (500, 50_000, None, 25e6)}, dict(stop, unmatched=True))]:
            wallets = {"w": {"positions": positions, "triggers": [order], "pnl": 0}}
            self.assertEqual(build_clusters(wallets, {"BTC": 50_000})["BTC"], {})
            self.assertEqual(sum(build_map(wallets, {"BTC": 50_000})["BTC"]["long_stop"]), 0)
        wallets = {"w": {"positions": {"BTC": (1, 50_000, None, 50_000)}, "triggers": [stop], "pnl": 0}}
        self.assertEqual(sum(build_map(wallets, {"BTC": 50_000})["BTC"]["long_stop"]), 49000)
        self.assertFalse(any(build_clusters(wallets, {"BTC": 50_000})["BTC"].values()))

    def test_clusters_scope_fars_gap_and_current_side(self):
        def entry(px, usd=4e6):
            return {"coin": "BTC", "kind": "stop", "side": "long", "px": px, "usd": usd}
        wallets = {
            "a": {"pnl": 1, "positions": {"BTC": (500, 47000, 46100, 24e6)},
                  "triggers": [entry(46100), entry(46225), entry(46375), entry(48500), entry(40000)]},
            "b": {"pnl": -1, "positions": {"BTC": (500, 47000, 48100, 24e6)}, "triggers": [entry(46225)]},
        }
        levels = build_clusters(wallets, {"BTC": 47000})["BTC"]
        self.assertEqual([(c["lo"], c["hi"], c["usd"]) for c in levels["stop_cluster", "everyone"]],
                         [(46100, 46250, 12e6), (46375, 46400, 4e6)])
        self.assertEqual(levels["stop_cluster", "pnl"][0]["usd"], 8e6)
        self.assertEqual(levels["forced_flow", "everyone"][0]["usd"], 35.5e6)
        self.assertIsNone(levels["liq_cluster", None][0]["far"])
        self.assertEqual(levels["forced_flow", "everyone"][0]["far"], 46100)
        self.assertEqual(coverage(wallets, {"BTC": 47000}, {"BTC": 94e6})["BTC"]["share"], .25)
