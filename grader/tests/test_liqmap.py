import copy
import json
import unittest
from pathlib import Path

from grader.contract import validate
from grader.hlmap import build_map

FIXTURE = Path(__file__).resolve().parents[2] / "contract" / "fixtures" / "levels_latest.json"


def trig(kind, side, px, usd, coin="BTC"):
    return {"coin": coin, "kind": kind, "side": side, "px": px, "usd": usd}


def wallet(position=None, triggers=(), coin="BTC"):
    return {"pnl": 0, "positions": {coin: position} if position else {}, "triggers": list(triggers)}


class BuildMapTests(unittest.TestCase):
    def build(self, wallets, price=47010):
        return build_map(wallets, {"BTC": price})["BTC"]

    def test_geometry_and_clipping(self):
        m = self.build({})
        self.assertEqual((m["bin"], m["range"]), (25, 0.08))
        self.assertEqual(m["p0"] % 25, 0)
        self.assertLessEqual(m["p0"], 47010 * 0.92)
        self.assertGreater(m["p0"], 47010 * 0.92 - 25)
        self.assertGreaterEqual(m["p0"] + m["n"] * 25, 47010 * 1.08)
        self.assertLess(m["p0"] + (m["n"] - 1) * 25, 47010 * 1.08)
        for key in ("long_liq", "short_entry", "long_tp"):
            self.assertEqual(len(m[key]), m["n"])

    def test_liq_binning_edges_and_sides(self):
        w = {"a": wallet((2, 47000, 45000, 94000)),      # long, liq below: counted
             "b": wallet((1, 47000, 49000, 47000)),      # long, liq above price: ignored
             "c": wallet((-1, 47000, 49000, 47000)),     # short, liq above: counted
             "d": wallet((-1, 47000, 45000, 47000)),     # short, liq below: ignored
             "e": wallet((1, 47000, 45024.9, 47000))}    # same bin as 45000
        m = self.build(w)
        i = (45000 - m["p0"]) // 25
        self.assertEqual(m["long_liq"][int(i)], round(2 * 47010 + 47010))
        self.assertEqual(sum(m["long_liq"]), 3 * 47010)
        self.assertEqual(sum(m["short_liq"]), 47010)
        self.assertEqual(m["short_liq"][int((49000 - m["p0"]) // 25)], 47010)
        # exact bin edge belongs to the upper bin
        e = self.build({"a": wallet((1, 47000, 45025, 1))})
        self.assertEqual(e["long_liq"][int((45025 - e["p0"]) // 25)], 47010)
        self.assertEqual(e["long_liq"][int((45000 - e["p0"]) // 25)], 0)

    def test_stops_and_take_profits_sides(self):
        t = [trig("stop", "long", 46000, 5e6), trig("stop", "long", 48000, 9e6),     # wrong side ignored
             trig("stop", "short", 48000, 4e6), trig("stop", "short", 46000, 9e6),
             trig("tp", "long", 48500, 3e6), trig("tp", "long", 46000, 9e6),
             trig("tp", "short", 46500, 2e6), trig("tp", "short", 48500, 9e6),
             trig("stop", "long", 60000, 9e6),                                          # out of range
             trig("stop", "long", 46000, 1e6, coin="ETH")]
        m = self.build({"a": wallet((200, 47000, None, 9.4e6), t),
                        "b": wallet((-200, 47000, None, 9.4e6), t)})
        self.assertEqual((sum(m["long_stop"]), sum(m["short_stop"])), (5e6, 4e6))
        self.assertEqual((sum(m["long_tp"]), sum(m["short_tp"])), (3e6, 2e6))
        self.assertEqual(m["long_stop"][int((46000 - m["p0"]) // 25)], 5e6)

    def test_entries_and_range_clip(self):
        w = {"a": wallet((1, 46000, 40000, 1)), "b": wallet((-2, 48000, 52000, 1)),
             "c": wallet((1, 30000, 20000, 1))}  # entry far below range
        m = self.build(w)
        self.assertEqual(m["long_entry"][int((46000 - m["p0"]) // 25)], 47010)
        self.assertEqual(m["short_entry"][int((48000 - m["p0"]) // 25)], 94020)
        self.assertEqual(sum(m["long_entry"]), 47010)
        self.assertEqual(m["skew"]["long_wallets"], 2)  # skew still counts c

    def test_skew(self):
        w = {"a": wallet((2, 46000, None, 1)),      # long in profit: +2020
             "b": wallet((1, 48000, 40000, 1)),     # long under water: -990
             "c": wallet((-1, 48000, 52000, 1)),    # short in profit: +990
             "d": wallet((-3, 46000, 52000, 1)),    # short under water: -3030
             "e": wallet(coin="ETH", position=(5, 1, 1, 1))}
        s = self.build(w)["skew"]
        self.assertEqual(s, {"long_usd": 3 * 47010, "short_usd": 4 * 47010,
                             "long_upnl_usd": 2020 - 990, "short_upnl_usd": 990 - 3030,
                             "long_in_profit_usd": 2 * 47010, "short_in_profit_usd": 47010,
                             "long_wallets": 2, "short_wallets": 2})

    def test_ints_and_missing_fields(self):
        w = {"a": wallet((0.123456, 46000.5, 45000.5, 1), [trig("tp", "long", 48000.5, 12345.678)]),
             "b": {"pnl": None, "positions": None, "triggers": None}}
        m = self.build(w, price=47010.37)
        for key in ("long_liq", "long_tp", "long_entry"):
            self.assertTrue(all(type(x) is int for x in m[key]))
        self.assertTrue(all(type(v) is int for v in m["skew"].values()))
        self.assertEqual(validate("levels_latest", self.wrap(m)), [])

    def wrap(self, m):
        d = json.loads(FIXTURE.read_text())
        d["coins"]["BTC"]["map"] = m
        return d

    def test_eth_bin(self):
        m = build_map({"a": wallet((10, 1700, 1600, 1), coin="ETH")}, {"ETH": 1711.2})["ETH"]
        self.assertEqual(m["bin"], 2)
        self.assertEqual(m["long_liq"][int((1600 - m["p0"]) // 2)], 17112)


class MapContractTests(unittest.TestCase):
    def setUp(self):
        self.doc = json.loads(FIXTURE.read_text())

    def test_fixture_valid_with_and_without_map(self):
        self.assertIn("map", self.doc["coins"]["BTC"])
        self.assertEqual(validate("levels_latest", self.doc), [])
        for coin in self.doc["coins"].values():
            del coin["map"]
        self.assertEqual(validate("levels_latest", self.doc), [])

    def test_rejections(self):
        def bad(edit):
            d = copy.deepcopy(self.doc)
            edit(d["coins"]["BTC"]["map"])
            return validate("levels_latest", d)
        self.assertTrue(bad(lambda m: m["long_liq"].pop()))
        self.assertTrue(bad(lambda m: m.update(extra=1)))
        self.assertTrue(bad(lambda m: m["skew"].update(extra=1)))
        self.assertTrue(bad(lambda m: m.pop("short_tp")))
        self.assertTrue(bad(lambda m: m["skew"].pop("long_wallets")))
        self.assertTrue(bad(lambda m: m["long_liq"].__setitem__(0, 1.5)))
        self.assertTrue(bad(lambda m: m["long_liq"].__setitem__(0, -1)))
        self.assertTrue(bad(lambda m: m["skew"].__setitem__("long_usd", -1)))
        self.assertTrue(bad(lambda m: m.update(p0=m["p0"] + 7)))
        self.assertTrue(bad(lambda m: m.update(n=m["n"] + 1)))
        self.assertFalse(bad(lambda m: m["skew"].update(long_upnl_usd=-5, short_upnl_usd=-7)))
        self.assertFalse(bad(lambda m: m.update(p0=float(m["p0"]) + 1e-9)))


if __name__ == "__main__":
    unittest.main()
