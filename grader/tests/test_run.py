import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from grader.config import DAY_MS, MINUTE_MS
from grader.contract import validate
from grader.pivots import make_level
from grader.registry import Registry
from grader.run import poll_wallets, run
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
