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
from grader.run import poll_wallets, run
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
