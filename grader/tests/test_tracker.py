import asyncio
import json
import unittest

from grader import config as cfg
from grader.hlapi import InfoClient
from grader.registry import Registry
from grader.tracker import Tracker, TradeStream, parse_trades

MIN = 60_000
A, B, C, D = ("0x" + c * 40 for c in "abcd")
PRICES = {"BTC": 100_000.0, "ETH": 3_000.0}


class World:
    """Fake clock shared by the tracker, its client and a fake exchange."""
    def __init__(self):
        self.t = 1_000_000.0
        self.requests = []   # (seconds, type, weight)
        self.state = {}      # addr -> clearinghouse payload
        self.orders = {}
        self.fail = False

    def clock(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds

    def transport(self, body):
        if self.fail:
            raise OSError("down")
        self.requests.append((self.t, body["type"]))
        if body["type"] == "clearinghouseState":
            return self.state.get(body["user"], {"assetPositions": []})
        return self.orders.get(body["user"], [])

    def tracker(self, **kwargs):
        client = InfoClient(transport=self.transport, clock=self.clock, sleep=self.sleep, weight_per_min=250)
        tracker = Tracker(client, now_ms=lambda: int(self.t * 1000), sleep=self.sleep, **kwargs)
        tracker.prices = dict(PRICES)
        return tracker


def position(coin="BTC", size=1.0, liq=90_000.0, value=100_000.0):
    return {"assetPositions": [{"position": {"coin": coin, "szi": str(size), "entryPx": "99000",
                                              "liquidationPx": None if liq is None else str(liq),
                                              "positionValue": str(value)}}]}


def trigger(px, coin="BTC", side="A"):
    return {"coin": coin, "isTrigger": True, "orderType": "Stop Market", "side": side, "triggerPx": str(px),
            "sz": "1", "reduceOnly": True, "children": []}


def wallet(**kw):
    base = {"trade_ms": 0, "position_ms": None, "order_ms": None, "positions": {}, "triggers": [],
            "retry_ms": 0, "notional": 0.0}
    base.update(kw)
    return base


class ParseTradesTests(unittest.TestCase):
    def msg(self, *trades):
        return {"channel": "trades", "data": list(trades)}

    def trade(self, coin="BTC", sz="0.02", px="100000", users=(A, B), time=5):
        return {"coin": coin, "sz": sz, "px": px, "users": list(users), "time": time}

    def test_threshold_both_users_and_coins(self):
        rows = parse_trades(self.msg(self.trade(), self.trade(sz="0.009"), self.trade(coin="SOL"),
                                     self.trade(coin="ETH", sz="1", px="3000", users=(C.upper().replace("0X", "0x"), D))))
        self.assertEqual(sorted(rows), sorted([(A, 5), (B, 5), (C, 5), (D, 5)]))

    def test_bad_rows_ignored(self):
        bad = [None, 5, {}, {"coin": "BTC"}, self.trade(sz="x"), self.trade(px=None), self.trade(users=("nope", 3, A)),
               self.trade(sz="nan"), self.trade(time="soon")]
        self.assertEqual(parse_trades(self.msg(*bad)), [(A, 5)])
        self.assertEqual(parse_trades({"channel": "book", "data": []}), [])
        self.assertEqual(parse_trades({"channel": "trades", "data": "x"}), [])
        self.assertEqual(parse_trades("x"), [])

    def test_stream_drain_keeps_latest_and_clears(self):
        stream = TradeStream()
        stream.feed(self.msg(self.trade(time=9), self.trade(time=4, users=(A,))))
        self.assertEqual(stream.drain(), {A: 9, B: 9})
        self.assertEqual(stream.drain(), {})

    def test_reconnects_with_backoff_and_collects(self):
        class Socket:
            def __init__(self, messages):
                self.messages, self.sent = messages, []
            async def __aenter__(self):
                return self
            async def __aexit__(self, *a):
                return False
            async def send(self, text):
                self.sent.append(json.loads(text)["subscription"]["coin"])
            async def recv(self):
                if not self.messages:
                    raise ConnectionError("closed")
                return self.messages.pop(0)

        good = json.dumps({"channel": "trades", "data": [{"coin": "BTC", "sz": "1", "px": "100000",
                                                           "users": [A, B], "time": 7}]})
        sockets = [Socket(["not json", good]), None, Socket([good])]
        delays = []
        stream = TradeStream()

        def connect():
            sock = sockets.pop(0)
            if sock is None:
                raise OSError("refused")
            return sock

        async def sleep(delay):
            delays.append(delay)
            if not sockets:
                stream.stop()

        stream._connect, stream._sleep = connect, sleep
        asyncio.run(stream._main())
        self.assertEqual(delays, [5, 10, 5])  # delivered -> 5, refused -> doubles, delivered again -> reset
        self.assertEqual(stream.drain(), {A: 7, B: 7})


class TierTests(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.tracker = self.world.tracker()

    def tier(self, **kw):
        return self.tracker.tier(wallet(**kw))

    def test_tiers(self):
        pos = lambda liq: {"BTC": (1.0, 99_000.0, liq, 100_000.0)}
        self.assertEqual(self.tier(), "new")
        self.assertEqual(self.tier(position_ms=1), "flat")
        self.assertEqual(self.tier(position_ms=1, positions=pos(70_000.0)), "holding")
        self.assertEqual(self.tier(position_ms=1, positions=pos(None)), "holding")

    def test_near_by_liquidation_price_both_sides(self):
        pos = lambda liq: {"BTC": (1.0, 99_000.0, liq, 100_000.0)}
        self.assertEqual(self.tier(position_ms=1, positions=pos(90_500.0)), "near")
        self.assertEqual(self.tier(position_ms=1, positions=pos(109_900.0)), "near")
        self.assertEqual(self.tier(position_ms=1, positions=pos(89_000.0)), "holding")
        eth = {"ETH": (-2.0, 2900.0, 3200.0, 6000.0)}
        self.assertEqual(self.tier(position_ms=1, positions=eth), "near")

    def test_near_by_trigger_price(self):
        pos = {"BTC": (1.0, 99_000.0, 50_000.0, 100_000.0)}
        near = [{"coin": "BTC", "kind": "stop", "side": "long", "px": 95_000.0, "sz": 1, "usd": 95_000.0}]
        far = [{"coin": "BTC", "kind": "stop", "side": "long", "px": 80_000.0, "sz": 1, "usd": 80_000.0}]
        self.assertEqual(self.tier(position_ms=1, positions=pos, triggers=near), "near")
        self.assertEqual(self.tier(position_ms=1, positions=pos, triggers=far), "holding")

    def test_due_times_and_order(self):
        t = self.tracker
        near = {"BTC": (1.0, 99_000.0, 95_000.0, 1e5)}
        hold = {"BTC": (1.0, 99_000.0, 50_000.0, 1e5)}
        t.wallets = {
            A: wallet(position_ms=0, positions=near),                     # due at 10 min
            B: wallet(position_ms=0, positions=hold),                     # due at 60 min
            C: wallet(position_ms=0),                                     # flat, due at 180 min
            D: wallet(trade_ms=5, position_ms=None),                      # never polled
        }
        self.assertEqual(t.position_due(t.wallets[A]), 10 * MIN)
        self.assertEqual(t.position_due(t.wallets[B]), 60 * MIN)
        self.assertEqual(t.position_due(t.wallets[C]), 180 * MIN)
        self.assertIsNone(t.position_due(t.wallets[D]))
        self.assertEqual(t.next_positions(5 * MIN), D)       # new first
        t.wallets[D]["position_ms"] = 4 * MIN                # flat now, nothing else due before 10 min
        self.assertIsNone(t.next_positions(9 * MIN))
        self.assertEqual(t.next_positions(10 * MIN), A)
        self.assertEqual(t.next_positions(61 * MIN), A)      # A is the most overdue
        t.wallets[A]["position_ms"] = 60 * MIN
        self.assertEqual(t.next_positions(61 * MIN), B)
        self.assertEqual(t.next_positions(200 * MIN), A)     # near (due 70) comes before holding and flat
        t.wallets[A]["position_ms"] = 200 * MIN
        self.assertEqual(t.next_positions(200 * MIN), B)     # then the holder, before flat C (due 180) and D (184)

    def test_restart_backlog_refreshes_biggest_holders_before_new_wallets(self):
        far = lambda usd: {"BTC": (1.0, 99_000.0, 50_000.0, usd)}
        t = self.tracker
        t.wallets = {
            A: wallet(position_ms=0, positions=far(1e5), notional=1e5),
            B: wallet(position_ms=0, positions=far(5e7), notional=5e7),
            C: wallet(trade_ms=5, position_ms=None),
            D: wallet(position_ms=0),
        }
        order = []
        for _ in range(4):
            addr = t.next_positions(600 * MIN)
            order.append(addr)
            t.wallets[addr]["position_ms"] = 600 * MIN
        self.assertEqual(order, [B, A, C, D])

    def test_newest_discovery_polled_first(self):
        self.tracker.wallets = {A: wallet(trade_ms=10), B: wallet(trade_ms=30), C: wallet(trade_ms=20)}
        self.assertEqual(self.tracker.next_positions(1), B)

    def test_stream_trade_redues_flat_wallet(self):
        t = self.tracker
        t.wallets = {A: wallet(trade_ms=0, position_ms=100 * MIN)}
        self.assertEqual(t.position_due(t.wallets[A]), 280 * MIN)
        t.wallets[A]["trade_ms"] = 101 * MIN
        self.assertEqual(t.position_due(t.wallets[A]), 110 * MIN)
        t.wallets[A]["trade_ms"] = 99 * MIN   # trade before the poll changes nothing
        self.assertEqual(t.position_due(t.wallets[A]), 280 * MIN)

    def test_failed_wallet_waits_before_retry(self):
        t = self.tracker
        t.wallets = {A: wallet(trade_ms=1)}
        self.world.fail = True
        self.assertTrue(t.step())
        self.assertEqual(t.errors, 1)
        self.world.fail = False
        self.assertFalse(t.step())
        self.world.t += 61
        self.assertTrue(t.step())


class PollTests(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.tracker = self.world.tracker()

    def test_poll_records_positions_and_outbox(self):
        w = self.world
        w.state[A] = position(liq=95_000.0)
        t = self.tracker
        t.wallets = {A: wallet(trade_ms=1)}
        self.assertTrue(t.step())
        self.assertEqual(t.wallets[A]["positions"]["BTC"][2], 95_000.0)
        self.assertEqual(t.wallets[A]["notional"], 100_000.0)
        obs = t.drain()
        self.assertEqual([(o["kind"], o["addr"]) for o in obs], [("positions", A)])
        self.assertEqual(t.drain(), [])

    def test_orders_for_position_holders_near_first_then_by_size(self):
        w = self.world
        t = self.tracker
        pos = lambda liq, value: {"BTC": (1.0, 99_000.0, liq, value)}
        now = int(w.t * 1000)
        t.wallets = {
            A: wallet(position_ms=now, positions=pos(50_000.0, 9e6), notional=9e6),
            B: wallet(position_ms=now, positions=pos(95_000.0, 1e5), notional=1e5),
            C: wallet(position_ms=now, positions=pos(50_000.0, 2e6), notional=2e6),
            D: wallet(position_ms=now),   # flat: never polled for orders
        }
        w.orders[B] = [trigger(97_000)]
        order = []
        for _ in range(3):
            self.assertTrue(t.step())
            order.append(t.drain()[0]["addr"])
        self.assertEqual(order, [B, A, C])
        self.assertEqual(t.wallets[B]["triggers"][0]["px"], 97_000.0)
        self.assertFalse(t.step())      # nothing else due: positions fresh, orders done, D flat

    def test_orders_are_30_minutes_apart(self):
        t = self.tracker
        now = int(self.world.t * 1000)
        t.wallets = {A: wallet(position_ms=now, order_ms=now - 29 * MIN, positions={"BTC": (1.0, 9e4, 5e4, 1e5)})}
        self.assertFalse(t.step())
        self.world.t += 2 * 60
        self.assertTrue(t.step())
        self.assertEqual(t.drain()[0]["kind"], "orders")

    def test_order_budget_share_and_positions_continue(self):
        w = self.world
        t = self.tracker
        now = int(w.t * 1000)
        pos = {"BTC": (1.0, 99_000.0, 50_000.0, 1e5)}
        t.wallets = {f"0x{i:040x}": wallet(position_ms=now, positions=pos, notional=1e5 - i) for i in range(10)}
        for i in range(10, 30):
            t.wallets[f"0x{i:040x}"] = wallet(trade_ms=i)
        for _ in range(30):
            t.step()
        kinds = [k for _, k in w.requests]
        orders_in_first_window = [r for r in w.requests if r[1] == "frontendOpenOrders" and r[0] < w.requests[0][0] + 60]
        self.assertLessEqual(len(orders_in_first_window) * cfg.ORDER_WEIGHT, cfg.ORDER_BUDGET_SHARE * 250)
        self.assertEqual(len(orders_in_first_window), 4)
        self.assertEqual(kinds.count("clearinghouseState"), 20)   # all new wallets still got their positions

    def test_pacing_never_exceeds_limit_in_any_rolling_minute(self):
        w = self.world
        t = self.tracker
        # 400 new wallets, many holding positions so orders are in play; the fake clock advances only by client sleeps.
        for i in range(400):
            addr = f"0x{i:040x}"
            w.state[addr] = position(liq=96_000.0)
            t.wallets[addr] = wallet(trade_ms=i)
        for _ in range(1200):
            t.step()
            w.t += 0.05
        weights = {"clearinghouseState": 2, "frontendOpenOrders": 20}
        times = [(s, weights[k]) for s, k in w.requests]
        self.assertGreater(len(times), 300)
        self.assertTrue(any(k == 'frontendOpenOrders' for _, k in w.requests))
        worst = max(sum(wt for s2, wt in times if s <= s2 < s + 60) for s, _ in times)
        self.assertLessEqual(worst, 250)
        order_worst = max(sum(wt for s2, k in w.requests for wt in [20] if k == "frontendOpenOrders" and s <= s2 < s + 60)
                          for s, k in w.requests)
        self.assertLessEqual(order_worst, 0.35 * 250)

    def test_flat_result_clears_triggers(self):
        w = self.world
        t = self.tracker
        now = int(w.t * 1000)
        t.wallets = {A: wallet(position_ms=now - 11 * MIN, order_ms=now - MIN, positions={"BTC": (1.0, 9e4, 95_000.0, 1e5)},
                               triggers=[{"coin": "BTC", "kind": "stop", "side": "long", "px": 9e4, "sz": 1, "usd": 9e4}])}
        self.assertTrue(t.step())
        self.assertEqual(t.wallets[A]["triggers"], [])
        self.assertEqual([o["kind"] for o in t.drain()], ["positions", "orders"])

    def test_waits_for_prices(self):
        self.tracker.prices = {}
        self.tracker.wallets = {A: wallet(trade_ms=1)}
        self.assertFalse(self.tracker.step())

    def test_exception_in_loop_does_not_kill_thread(self):
        t = self.tracker
        calls = []

        def step():
            calls.append(1)
            if len(calls) < 3:
                raise RuntimeError("boom")
            t.stop()
            return False

        t.step = step
        t.run_forever()
        self.assertEqual(len(calls), 3)
        self.assertEqual(t.errors, 2)


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.tracker = self.world.tracker()

    def test_learns_seeds_with_known_times_and_forgets_dropped(self):
        reg = Registry()
        reg.add(A, 100, value=2e5)
        reg.record_positions(A, {"BTC": (1.0, 9e4, 5e4, 1e5)}, 500)
        reg.record_orders(A, [], 600)
        reg.add(B, 200, src="stream")
        self.tracker.wallets = {C: wallet()}
        self.tracker.sync(reg, PRICES, 1000)
        t = self.tracker
        self.assertEqual(set(t.wallets), {A, B})
        self.assertEqual((t.wallets[A]["position_ms"], t.wallets[A]["order_ms"]), (500, 600))
        self.assertIsNone(t.wallets[B]["position_ms"])
        self.assertEqual(t.wallets[B]["trade_ms"], 200)
        self.assertEqual(t.prices, PRICES)
        self.assertEqual(t.drain(), [])

    def test_stream_trade_reaches_tracker_for_flat_wallet(self):
        reg = Registry()
        reg.add(A, 100, src="stream")
        reg.record_positions(A, {}, 500)
        self.tracker.sync(reg, PRICES, 1000)
        reg.add(A, 900, src="stream")
        self.tracker.sync(reg, PRICES, 1000)
        t = self.tracker
        self.assertEqual(t.position_due(t.wallets[A]), 500 + cfg.FLAT_TRADE_EVERY_MS)

    def test_reports_again_what_a_failed_run_never_saved(self):
        t = self.tracker
        t.wallets = {A: wallet(position_ms=800, order_ms=700)}
        reg = Registry()
        reg.add(A, 100)
        t.sync(reg, PRICES, 1000)
        self.assertEqual([o["kind"] for o in t.drain()], ["positions", "orders"])


if __name__ == "__main__":
    unittest.main()
