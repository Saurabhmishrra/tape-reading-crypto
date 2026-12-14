"""Guard live coverage, closed-candle reuse and the position scheduling cost."""
import sqlite3
import unittest
from contextlib import closing
from unittest.mock import patch

from grader import config as cfg, oi_history
from grader.hlapi import InfoClient
from grader.live import extra_order_checks
from grader.registry import Registry
from grader.run import closed_candles
from grader.tests.test_tracker import World, wallet

M = cfg.MINUTE_MS
T = 20 * cfg.DAY_MS


class RefreshTests(unittest.TestCase):
    def test_rolling_candles_keep_closed_bars_and_accept_corrections(self):
        calls = []
        missing = set()
        def transport(body):
            req = body["req"]
            start, end = req["startTime"], req["endTime"]
            span = M if req["interval"] == "1m" else cfg.DAY_MS
            calls.append((start, end))
            return [dict(t=t, o=1, h=3, l=1, c=2 if t == T-M and end > T else 1)
                    for t in range(start // span * span, end + 1, span) if t not in missing]
        client = InfoClient(transport, weight_per_min=1000)
        client.closed_cache = {}
        def minute(t):
            return closed_candles(client, "BTC", "1m", t - cfg.DAY_MS, t)
        self.assertEqual(minute(T)[-1][-1], 1)
        rows = minute(T+M)
        self.assertEqual(calls[-1][0], T-9*M)
        self.assertEqual(len(rows), 1440)
        self.assertEqual(rows[-2][-1], 2)
        self.assertEqual(rows[-1][0], T)
        missing.add(T+M)
        self.assertEqual(len(minute(T+2*M)), 1439)
        missing.clear()
        self.assertEqual(len(minute(T+3*M)), 1440)
        self.assertEqual(calls[-1][0], T+3*M-cfg.DAY_MS)
        for t in [T, T+M, T+cfg.DAY_MS]:
            days = closed_candles(client, "BTC", "1d", t-16*cfg.DAY_MS, t)
            self.assertEqual(days[-1][0], t // cfg.DAY_MS * cfg.DAY_MS - cfg.DAY_MS)
        self.assertEqual(len(calls), 6)

    def test_extra_checks_respect_both_limits_and_exclude_expired_wallets(self):
        world = World()
        tr = world.tracker()
        now = tr.now_ms()
        for i in range(30):
            tr.wallets[str(i)] = wallet(position_ms=now if i else now-16*M,
                positions={"BTC": (1, 100000, 99000, 1e5)}, notional=1e5-i)
        client = InfoClient(world.transport, world.clock, world.sleep, cfg.GRADE_WEIGHT)
        client._reserve(62)
        for _ in range(4):
            tr.step()
        self.assertFalse(tr.order_room(now))
        extra_order_checks(client, tr)
        ids = {r["addr"] for r in tr.drain()}
        self.assertEqual(len(ids), 10)
        self.assertNotIn("0", ids)
        self.assertEqual(client.total, 182)
        self.assertEqual(tr.client.total, 80)
        self.assertEqual(client.limit + tr.client.limit, 450)
        extra_order_checks(client, tr)
        self.assertEqual(tr.drain(), [])

    def test_warm_cycles_wait_for_rolling_budget_instead_of_skipping_a_batch(self):
        world = World()
        tr = world.tracker()
        now = tr.now_ms()
        tr.wallets = {str(i): wallet(position_ms=now, positions={"BTC": (1, 100000, 99000, 1e5)})
                      for i in range(40)}
        client = InfoClient(world.transport, world.clock, world.sleep, cfg.GRADE_WEIGHT)
        start = world.clock()
        for minute in range(5):
            world.t = start + 60 * minute
            client.deadline = world.t + 55
            client.weight_used = 0
            client._reserve(62)
            world.t += 2 if minute % 2 == 0 else 1
            extra_order_checks(client, tr)
            self.assertEqual(len(tr.drain()), 6)
            self.assertLessEqual(client.total, client.limit)
            self.assertLess(world.t, start + 60 * minute + 4)

    def test_discovery_and_overdue_flat_checks_survive_holder_backlog(self):
        tr = World().tracker()
        now = tr.now_ms()
        reg = Registry()
        for i in range(100):
            reg.add(str(i), now)
            reg.record_positions(str(i), {"BTC": (1, 1, None, 100000+i)}, now-(61+i)*M)
        reg.add("flat", now-181*M)
        reg.record_positions("flat", {}, now-181*M)
        for i in range(5):
            reg.add("new"+str(i), now-i)
        tr.sync(reg, tr.prices, now)
        # Exhaust the order share for this simulated minute.
        tr.order_log.append((now, 80))
        for _ in range(6):
            self.assertTrue(tr.step())
        self.assertEqual([row["addr"] for row in tr.drain()], ["new0", "new1", "new2", "99", "flat", "98"])

    def test_largest_positions_refresh_before_expiry_with_bounded_work(self):
        tr = World().tracker()
        reg = Registry()
        for coin in ("BTC", "ETH"):
            for i in range(100):
                addr = coin+str(i)
                reg.add(addr, T)
                reg.record_positions(addr, {coin: (1, 1, None, 1e6+i)}, T)
        tr.sync(reg, tr.prices, T)
        self.assertEqual(sum(w["large"] for w in tr.wallets.values()), 2*cfg.LARGE_PER_COIN)
        self.assertIsNone(tr.next_positions(T + 11*M))
        self.assertEqual(tr.next_positions(T + 12*M), "BTC68")
        self.assertEqual(tr.position_due(tr.wallets["ETH0"]), T + 60*M)
        self.assertEqual(tr.position_due(tr.wallets["ETH99"]), T + 12*M)
        tr.order_polls = 1
        for w in tr.wallets.values():
            w["order_ms"] = T
        self.assertIsNone(tr.next_orders(T + 13*M))
        self.assertEqual(tr.next_orders(T + 14*M), "BTC99")

    def test_market_slots_and_overlapping_requests(self):
        tr = World().tracker()
        now = tr.now_ms()
        tr.wallets = {
            "btc": wallet(position_ms=now, positions={"BTC": (1, 1, 99000, 100)}, notional=100),
            "eth": wallet(position_ms=now, positions={"ETH": (1, 1, 1000, 2e6)}, notional=2e6),
        }
        tr.order_polls = 5
        self.assertEqual(tr.next_orders(now), "eth")
        def overlap(addr):
            self.assertEqual(tr.next_orders(now), "btc")
            tr.wallets[addr]["positions"] = {}
            return []
        with patch.object(tr.client, "open_orders", overlap):
            tr.step(extra_client=tr.client)
        self.assertEqual(tr.drain(), [])
        self.assertFalse(tr._pending)

    def test_positions_no_repeated_full_scan_and_sync_invalidates(self):
        tr = World().tracker()
        tr.wallets = {str(i): wallet(trade_ms=i) for i in range(1000)}
        with patch.object(tr, "position_due", wraps=tr.position_due) as due:
            for i in range(85):
                addr = tr.next_positions(T)
                self.assertEqual(addr, str(999-i))
                tr.wallets[addr]["position_ms"] = T
            self.assertLess(due.call_count, 1300)
        reg = Registry()
        reg.add("other", T)
        tr.sync(reg, tr.prices, T)
        self.assertEqual(tr.next_positions(T), "other")

    def test_no_phantom_order_coverage_when_reopened(self):
        r = Registry()
        r.add("a", T)
        pos = {"ETH": (1, 1, None, 3000)}
        r.record_positions("a", pos, T)
        r.record_orders("a", [], T)
        r.record_positions("a", {}, T+1)
        r.record_positions("a", pos, T+2)
        self.assertEqual(r.order_coverage(T+2, ["ETH"])["ETH"]["checked"], 0)

    def test_latest_totals_do_not_promote_partial_stale_or_future_baskets(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute(oi_history.SCHEMA)
            db.execute(oi_history.COMPONENTS)
            db.executemany("INSERT INTO samples VALUES (?, ?, ?, ?)", [
                ("ETH", "eth", T-4*M, 1), ("BTC", "old", T-2*M, 2), ("BTC", "future", T+M, 3)])
            universe = {"BTC": {"a": "BTC", "b": "XBT"}}
            obs = {("a","BTC"): (20, 2), ("b","XBT"): (30, 3)}
            oi_history.store_samples(db, universe, obs, T-M)
            del obs[("b","XBT")]
            oi_history.store_samples(db, universe, obs, T)
            self.assertEqual(oi_history.latest_totals(db,T), {"BTC": ["a:BTC,b:XBT",T-M,50]})
