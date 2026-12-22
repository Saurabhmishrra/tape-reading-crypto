import json
import urllib.error
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from grader.config import DAY_MS, MINUTE_MS
from grader.contract import validate
from grader.pivots import make_level
from grader.registry import Registry
from grader.run import poll_wallets, price_context, run
from grader.hlmap import coverage
import websockets
from grader.store import load, save

NOW = (1_800_000_000_000 // DAY_MS) * DAY_MS + 15 * 60 * MINUTE_MS


class FakeClient:
    def __init__(self, reach=5000):
        self.reach = reach
        self.weight_used = 0

    def meta_ctxs(self):
        self.weight_used += 20
        return {"universe": [{"name": "BTC"}, {"name": "ETH"}]}, [
            {"midPx": "100000", "openInterest": "20"}, {"midPx": "3000", "openInterest": "200"}]

    def candles(self, coin, interval, start_ms, end_ms):
        self.weight_used += 20
        step = DAY_MS if interval == "1d" else MINUTE_MS
        last = end_ms // step * step
        start = max(last - self.reach * step, (start_ms + step - 1) // step * step)
        px = 100_000 if coin == "BTC" else 3000
        return [{"t": t, "o": px * 1.001, "h": px * 1.0018, "l": px * 1.0002, "c": px * 1.001}
                for t in range(start, last + step, step)]


async def discover(**_):
    return set()


class RunTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.data = Path(scratch.name) / "data"

    def run_grader(self, now=NOW, client=None, **kwargs):
        return run(self.data, now, 30, client or FakeClient(), discover, **kwargs)

    def test_map_coverage_uses_one_sided_open_interest(self):
        # 20 BTC reported = 10 long and 10 short. Wallets holding 6 of the longs and 4 of the shorts are half the market.
        prices, oi = price_context(FakeClient().meta_ctxs())
        wallets = {"a": {"positions": {"BTC": (6, 0, 0, 0)}}, "b": {"positions": {"BTC": (-4, 0, 0, 0)}}}
        self.assertEqual(oi, {"BTC": 1_000_000, "ETH": 300_000})
        self.assertEqual(coverage(wallets, prices, oi)["BTC"], {"map_usd": 500_000, "oi_usd": 1_000_000, "share": .5})

    def test_first_run_and_watermark(self):
        client = FakeClient()
        meta = self.run_grader(client=client)
        for kind in ("levels_latest", "scorecard", "meta"):
            value = json.loads((self.data / f"{kind}.json").read_text())
            self.assertEqual(validate(kind, value), [])
        state = load(self.data)
        self.assertEqual(meta["candles_processed"], 2)
        self.assertEqual(state["watermark"]["coins"], {"BTC": NOW - MINUTE_MS, "ETH": NOW - MINUTE_MS})
        self.assertEqual(meta["weight_used"], client.weight_used)
        later = self.run_grader(NOW + 3 * MINUTE_MS)
        self.assertEqual(later["candles_processed"], 6)
        self.assertGreater(later["episodes_open"], 0)
        self.run_grader(NOW + 65 * MINUTE_MS)
        self.assertTrue(load(self.data)["rows"])

    def test_legacy_rows_are_archived_but_excluded_after_upgrade(self):
        self.run_grader(backfill_days=2)
        state = load(self.data)
        from grader.tests.test_episodes import start
        pending = start()[0].to_state()["active"]
        for item in pending:
            item["open_ms"] = NOW - MINUTE_MS
            item["ends_ms"] = NOW + 59 * MINUTE_MS
        state["episodes"]["active"] = pending
        for r in [*state["rows"], *state["episodes"]["active"]]:
            r["id"] = r["id"].removeprefix("v2:")
            if r["parent_id"]:
                r["parent_id"] = r["parent_id"].removeprefix("v2:")
        ids = {r["id"] for r in state["rows"]}
        self.assertTrue(ids)
        active = {e["id"] for e in state["episodes"]["active"]}
        self.assertTrue(active)
        state["snapshots"].pop("cluster_rules")
        save(self.data, state, {})
        self.run_grader(NOW + MINUTE_MS)
        saved = load(self.data)
        self.assertTrue(ids <= {r["id"] for r in saved["rows"]})
        self.assertTrue(active <= {r["id"] for r in saved["rows"] if r["status"] == "stale"})
        self.assertEqual(json.loads((self.data / "scorecard.json").read_text())["rows"], [])
        self.assertEqual(saved["snapshots"]["cluster_rules"], 2)

    def test_backfill_excludes_forming_and_creates_pivot_and_round_rows(self):
        self.run_grader(backfill_days=3)
        state = load(self.data)
        self.assertLess(state["watermark"]["coins"]["BTC"], NOW)
        self.assertTrue({"pivot", "round"} <= {e["type"] for e in state["rows"] if not e["placebo"]})
        self.assertTrue(all(e["close_ms"] < NOW for e in state["rows"]))

    def test_gap_beyond_candle_reach_recorded(self):
        self.run_grader(NOW - 4 * DAY_MS)
        meta = self.run_grader(NOW, FakeClient(reach=50))
        self.assertEqual(meta["gaps"], [{"from_ms": NOW - 4 * DAY_MS, "to_ms": NOW - 51 * MINUTE_MS}])

    def test_complete_bundle_survives_failed_generation(self):
        self.run_grader()
        path = self.data / "bundle.json"
        before = path.read_bytes()
        bundle = json.loads(before)
        self.assertEqual(bundle["run_ms"], bundle["scorecard"]["generated_ms"])
        self.assertEqual(bundle["run_ms"], bundle["meta"]["run_started_ms"])
        with patch("grader.run.scorecard", return_value={}):
            self.run_grader(NOW + MINUTE_MS)
        self.assertEqual(path.read_bytes(), before)

    def test_bad_scorecard_keeps_previous_file(self):
        self.run_grader()
        before = (self.data / "scorecard.json").read_bytes()
        with patch("grader.run.scorecard", return_value={}):
            meta = self.run_grader(NOW + MINUTE_MS)
        self.assertTrue(any(e.startswith("scorecard:") for e in meta["errors"]))
        self.assertEqual((self.data / "scorecard.json").read_bytes(), before)

    def test_polling_stops_at_reserved_deadline(self):
        time = [0]
        registry = Registry()
        for i in range(5):
            registry.add(str(i), NOW, i)
        class SlowClient:
            def clearinghouse(self, addr):
                time[0] += 6
                return {"assetPositions": []}
        wallets, orders = poll_wallets(SlowClient(), registry, NOW, 12, lambda: time[0], [])
        self.assertEqual((wallets, orders, time[0]), (2, 0, 12))


ADDR = lambda i: "0x%040x" % i


class ReachClient(FakeClient):
    def portfolio(self, addr):
        return []

    def clearinghouse(self, addr):
        return {"assetPositions": []}

    def open_orders(self, addr):
        return []


class RobustnessTests(unittest.TestCase):
    setUp = RunTests.setUp
    run_grader = RunTests.run_grader

    def test_discovery_survives_dropped_feed(self):
        async def dropped(*, seconds, found=None, **_):
            for i in range(3):
                found.add(ADDR(i + 1))
            raise websockets.ConnectionClosedError(None, None)

        meta = run(self.data, NOW, 300, ReachClient(), dropped, seed=lambda: [])
        self.assertTrue(any(e.startswith("discover: ConnectionClosedError") for e in meta["errors"]), meta["errors"])
        for kind in ("levels_latest", "scorecard", "meta"):
            self.assertEqual(validate(kind, json.loads((self.data / f"{kind}.json").read_text())), [])
        self.assertEqual(meta["wallets_known"], 3)

    def test_meta_ctxs_http_error_writes_meta_and_skips_publish(self):
        self.run_grader()
        before = {k: (self.data / f"{k}.json").read_bytes() for k in ("levels_latest", "scorecard")}
        state = load(self.data)

        class Down(FakeClient):
            def meta_ctxs(self):
                raise urllib.error.HTTPError("https://api.hyperliquid.xyz/info", 500, "boom", {}, None)

        meta = self.run_grader(NOW + MINUTE_MS, Down())
        self.assertTrue(any("HTTPError" in e for e in meta["errors"]), meta["errors"])
        self.assertEqual(json.loads((self.data / "meta.json").read_text()), meta)
        self.assertEqual(validate("meta", meta), [])
        for kind, data in before.items():
            self.assertEqual((self.data / f"{kind}.json").read_bytes(), data)
        self.assertEqual(load(self.data)["watermark"], state["watermark"])

    def test_candle_failure_writes_meta_and_skips_publish(self):
        self.run_grader()
        before = (self.data / "scorecard.json").read_bytes()

        class NoCandles(FakeClient):
            def candles(self, *a):
                raise urllib.error.URLError("offline")

        meta = self.run_grader(NOW + MINUTE_MS, NoCandles())
        self.assertTrue(any("URLError" in e for e in meta["errors"]), meta["errors"])
        self.assertEqual((self.data / "scorecard.json").read_bytes(), before)

    def poll(self, budget, big=10, small=40):
        registry = Registry()
        notional = {}
        for i in range(big + small):
            addr = ADDR(i + 1)
            registry.add(addr, NOW, 1)
            notional[addr] = (2_000_000 + i * 1000) if i < big else (50_000 + i)
        calls = []

        class Client:
            weight_used = 0

            def clearinghouse(self, addr):
                return {"assetPositions": [{"position": {
                    "coin": "BTC", "szi": "1", "entryPx": "100", "liquidationPx": None,
                    "positionValue": str(notional[addr])}}]}

            def open_orders(self, addr):
                calls.append(addr)
                return []

            def portfolio(self, addr):
                return []

        # Positions are known before the order phase, as for wallets polled in earlier runs.
        for addr, usd in notional.items():
            registry.record_positions(addr, {"BTC": (1, 100, None, usd)}, NOW)
        poll_wallets(Client(), registry, NOW, 10**9, lambda: 0, [], weight_budget=budget)
        return calls, notional

    def test_order_poll_budget(self):
        calls, notional = self.poll(3000)
        self.assertLessEqual(len(calls) * 20, 0.35 * 3000)
        self.assertEqual(len(calls), 50)  # 1,050 weight fits all 50 wallets
        usd = [notional[a] for a in calls]
        self.assertEqual(usd[:10], sorted(usd[:10], reverse=True))
        self.assertTrue(all(u >= 1_000_000 for u in usd[:10]))
        small_budget, _ = self.poll(600)  # 210 weight: only the 10 big wallets
        self.assertEqual(len(small_budget), 10)
        self.assertTrue(all(notional[a] >= 1_000_000 for a in small_budget))
        leftover, _ = self.poll(1000)  # 350 weight: 10 big and 7 small
        self.assertEqual(len(leftover), 17)
        self.assertEqual([notional[a] >= 1_000_000 for a in leftover], [True] * 10 + [False] * 7)


class LiveTrackerTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.data = Path(scratch.name) / "data"

    def test_live_run_applies_stream_wallets_and_observations_and_skips_listen_and_poll(self):
        from grader.tracker import Tracker, TradeStream
        a, b, c = ("0x" + ch * 40 for ch in "abc")
        stream = TradeStream()
        stream.feed({"channel": "trades", "data": [{"coin": "BTC", "sz": "1", "px": "100000", "users": [a, b], "time": NOW}]})
        tracker = Tracker(FakeClient(), now_ms=lambda: NOW)
        tracker.outbox = [
            {"kind": "positions", "addr": a, "positions": {"BTC": (1.0, 99_000.0, 95_000.0, 100_000.0)}, "ms": NOW},
            {"kind": "orders", "addr": a, "ms": NOW, "triggers": [{"coin": "BTC", "kind": "stop", "side": "long",
                                                                    "px": 97_000.0, "sz": 1.0, "usd": 97_000.0}]},
            {"kind": "positions", "addr": c, "positions": {}, "ms": NOW},  # unknown to the registry: added first
        ]
        listened = []

        async def listen(**kw):
            listened.append(kw)
            return set()

        with patch("grader.run.poll_wallets") as poll:
            meta = run(self.data, NOW, 30, FakeClient(), listen, seed=lambda: [], live=True, tracker=tracker, stream=stream)
        poll.assert_not_called()
        self.assertEqual(listened, [])
        self.assertEqual((meta["wallets_polled"], meta["orders_polled"]), (2, 1))
        wallets = load(self.data)["registry"]["wallets"]
        self.assertEqual(set(wallets), {a, b, c})
        self.assertEqual(wallets[b]["src"], "stream")
        self.assertEqual(wallets[b]["seen_ms"], NOW)
        self.assertEqual(wallets[a]["position_ms"], NOW)
        self.assertEqual(wallets[a]["triggers"][0]["px"], 97_000.0)
        self.assertEqual(set(tracker.wallets), {a, b, c})   # synced back
        self.assertEqual(tracker.prices["BTC"], 100_000.0)
        bundle = json.loads((self.data / "bundle.json").read_text())
        self.assertEqual(sum(bundle["levels"]["coins"]["BTC"]["map"]["long_stop"]), 97_000)
        self.assertEqual(sum(bundle["levels"]["coins"]["BTC"]["map"]["long_liq"]), 100_000)
        self.assertEqual(stream.drain(), {})

    def test_live_grade_client_keeps_its_own_limit_with_tracker(self):
        from grader.hlapi import InfoClient
        from grader.tracker import Tracker
        fake = FakeClient()
        limits = []

        def transport(body):
            limits.append(client.limit)
            if body["type"] == "metaAndAssetCtxs":
                return fake.meta_ctxs()
            req = body["req"]
            return fake.candles(req["coin"], req["interval"], req["startTime"], req["endTime"])

        client = InfoClient(transport=transport, weight_per_min=200)
        run(self.data, NOW, 55, client, discover, seed=lambda: [], live=True, tracker=Tracker(fake))
        self.assertEqual(set(limits), {200})

    def test_without_tracker_live_still_polls_and_listens(self):
        with patch("grader.run.poll_wallets", return_value=(3, 1)) as poll:
            meta = run(self.data, NOW, 30, FakeClient(), discover, seed=lambda: [], live=True)
        poll.assert_called_once()
        self.assertEqual((meta["wallets_polled"], meta["orders_polled"]), (3, 1))

    def test_tracker_is_ignored_outside_live_mode(self):
        from grader.tracker import Tracker
        tracker = Tracker(FakeClient())
        tracker.outbox = [{"kind": "positions", "addr": "0x" + "a" * 40, "positions": {}, "ms": NOW}]
        with patch("grader.run.poll_wallets", return_value=(0, 0)) as poll:
            run(self.data, NOW, 30, FakeClient(), discover, seed=lambda: [], tracker=tracker)
        poll.assert_called_once()
        self.assertEqual(len(tracker.outbox), 1)
