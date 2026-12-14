import json
import sqlite3
import unittest
from contextlib import closing

from grader import oi_history
from grader.behaviour import behaviour, summarize
from grader.config import MINUTE_MS as M
from grader.contract import validate
from grader.episodes import EpisodeBook, verified_path
from grader.registry import Registry
from grader.tests.test_episodes import candle, start, T0
from grader.tracker import Tracker, TradeStream


class BehaviourTests(unittest.TestCase):
    def test_same_bar_two_orders_and_unverified_fallback(self):
        bar = candle(1, 100.2, 100.4, 100, 100.01)
        for values, expected in (([100.2, 100.4, 100, 100.01], None), ([100.2, 100, 100.4, 100.01], 'held')):
            stream = TradeStream()
            stream.feed({"channel": "trades", "data": [
                {"coin": "BTC", "time": bar[0]+i, "px": px} for i, px in enumerate(values)]})
            book, _ = start()
            book.process("BTC", [bar], [], stream.paths("BTC", T0, T0 + 2*M))
            e = book.open_real()[0]
            self.assertTrue(e.ordered)
            self.assertEqual(e.label, expected)
            self.assertFalse(e.ambiguous)
        self.assertIsNone(verified_path(bar, [(bar[0], px) for px in values]))
        self.assertIsNone(verified_path(bar, [(bar[0]+i, px) for i, px in enumerate(values[1:])]))
        book, _ = start()
        book.process("BTC", [bar], [])
        e = book.open_real()[0]
        self.assertTrue(e.ambiguous)
        self.assertIsNone(e.label)
        self.assertEqual(summarize([e.row(bar[0])])['hold_range'], [0, 1])

    def test_complete_groups_and_reclaim_windows(self):
        book, _ = start()
        book.process("BTC", [candle(1, 100.2, 100.22, 99.75, 99.8), candle(2)], [])
        ep = book.open_real()[0]
        self.assertEqual(ep.label, "broken")
        self.assertTrue(ep.reclaim)
        self.assertEqual(summarize([ep.row(T0 + 2*M)])["reclaim_n"], 0)
        book = EpisodeBook(json.loads(json.dumps(book.to_state())))
        rows = book.process("BTC", [candle(i) for i in range(3, 61)], [])
        self.assertTrue(all(not validate("episode_row", r) for r in rows))
        self.assertEqual(len(rows), 4)
        self.assertEqual(behaviour(rows[1:], T0+61*M), [])
        data = behaviour(rows, T0+61*M)
        self.assertEqual(len(data), 2)
        self.assertEqual(data[0]["control"]["n"], 3)
        obs = data[0]["real"]
        self.assertEqual((obs["n"], obs["broken"], obs["reclaimed"], obs["reclaim_n"]), (1, 1, 1, 1))
        self.assertEqual(obs["moves"]["reclaimed"]["median_min"], 1)
        self.assertEqual(obs["moves"]["broken"]["horizons"]["15"][0], 1)
        self.assertEqual(behaviour(rows + [rows[0]], T0+61*M), [])
        rows[0].pop("reaction")
        self.assertEqual(behaviour(rows, T0+61*M), [])

    def test_reversal_then_touch_does_not_upgrade(self):
        book, _ = start()
        book.process("BTC", [candle(1, 100.2, 100.6, 100.15, 100.55), candle(2, low=100)], [])
        row = book.open_real()[0].row(T0 + 2*M)
        data = summarize([row])
        self.assertEqual([data[k] for k in ("front", "held", "later", "touched_first")], [1, 0, 1, 0])

    def test_coverage_measures_eligible_holders_even_with_empty_orders(self):
        registry = Registry()
        for i, age in enumerate([0, 15, 16, None]):
            registry.add(str(i), T0)
            w = registry.wallets[str(i)]
            w.update(positions={"BTC": (1, 50000, 49000, 50000)}, position_ms=T0,
                     order_ms=T0-age*M if age is not None else None)
        self.assertEqual(registry.order_coverage(T0, ["BTC"])["BTC"],
                         {"holders": 4, "checked": 2, "oldest_ms": 15*M, "notional_share": 0.5})
        self.assertEqual(registry.order_coverage(T0+16*M, ["BTC"])["BTC"]["holders"], 0)

    def test_order_rotation_retains_budget(self):
        tracker = Tracker()
        tracker.prices = {"BTC": 50000}
        for i in range(300):
            tracker.wallets[str(i)] = dict(positions={"BTC": (1, 50000, 49000 if i < 120 else 10000, 50000+i)},
                                           notional=50000+i, triggers=[], order_ms=None, retry_ms=0)
        seen = set()
        for minute in range(60):
            t = T0 + minute*M
            for w in tracker.wallets.values():
                w["position_ms"] = t
            for _ in range(4):
                self.assertTrue(tracker.order_room(t))
                addr = tracker.next_orders(t)
                seen.add(addr)
                tracker.order_polls += 1
                tracker.order_log.append((t, 20))
                tracker.wallets[addr]["order_ms"] = t
            self.assertFalse(tracker.order_room(t))
        self.assertEqual(len(seen), 135)

    def test_oi_legacy_and_components_cannot_mix(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute(oi_history.SCHEMA)
            db.execute(oi_history.COMPONENTS)
            universe = {"BTC": {"binance_perp": "BTC"}}
            obs = {("binance_perp", "BTC"): (100000, 50000)}
            db.execute("INSERT INTO samples VALUES ('BTC','binance_perp:BTC',?,90000)", (T0,))
            oi_history.store_samples(db, universe, obs, T0)
            oi_history.store_samples(db, universe, obs, T0+M)
            rows = db.execute("SELECT t, legs FROM components").fetchall()
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][0], T0+M)
            self.assertEqual(json.loads(rows[0][1]), {"binance_perp": [2, 50000]})
