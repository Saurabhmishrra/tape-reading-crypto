import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest

from grader import store
from grader.live import LiveSeed, publish_minute
from grader.run import run
from grader.tests.test_run import FakeClient, discover


class LiveGraderTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = (int(time.time() // 60) - 1) * 60_000 + 3000
        self.grade(self.root / "a", self.now - 60_000, 55)
        (self.root / "current").symlink_to("a")

    @staticmethod
    def grade(path, now, budget, **kwargs):
        return run(path, now, budget, FakeClient(), discover, seed=lambda: [], live=True)

    def test_restarts_and_duplicate_ticks_reuse_published_state(self):
        meta = publish_minute(self.root, self.now, self.grade)
        self.assertEqual(meta["candles_processed"], 2)
        self.assertEqual((self.root / "current").readlink(), Path("b"))
        self.assertIsNone(publish_minute(self.root, self.now, self.grade))
        later = publish_minute(self.root, self.now + 60_000, self.grade)
        self.assertEqual(later["watermark_ms"], meta["watermark_ms"] + 60_000)
        self.assertEqual((self.root / "current").readlink(), Path("a"))

    def test_publishes_with_tracker_and_stream(self):
        from functools import partial
        from grader.tracker import Tracker, TradeStream
        tracker, stream = Tracker(FakeClient()), TradeStream()
        stream.feed({"channel": "trades", "data": [{"coin": "ETH", "sz": "1", "px": "3000",
                                                    "users": ["0x" + "1" * 40], "time": self.now}]})
        grade = partial(run, client=FakeClient(), listen=discover, seed=lambda: [], tracker=tracker, stream=stream)
        meta = publish_minute(self.root, self.now, grade)
        self.assertEqual(meta["candles_processed"], 2)
        self.assertEqual(set(tracker.wallets), {"0x" + "1" * 40})

    def test_daily_wallet_seed_can_span_multiple_candles(self):
        from concurrent.futures import Future
        from unittest.mock import Mock
        pending = Future()
        pool = Mock()
        pool.submit.return_value = pending
        seed = LiveSeed(pool)
        self.assertIsNone(seed())
        self.assertIsNone(seed())
        pending.set_result([("wallet", 150000, None)])
        self.assertEqual(seed(), [("wallet", 150000, None)])
        self.assertIsNone(seed())
        pool.submit.assert_called_once()

    def test_short_run_reserves_weight_for_both_coins_after_heavy_wallet_polling(self):
        from unittest.mock import patch
        from grader.hlapi import DeadlineExceeded, InfoClient

        fake = FakeClient()
        limits = []
        def transport(body):
            if body["type"] == "metaAndAssetCtxs":
                return fake.meta_ctxs()
            req = body["req"]
            limits.append(client.limit)
            return fake.candles(req["coin"], req["interval"], req["startTime"], req["endTime"])

        client = InfoClient(transport=transport, weight_per_min=450)
        def exhaust_wallets(client, *args, **kwargs):
            with self.assertRaises(DeadlineExceeded):
                while True:
                    client._reserve(20)
            return 0, 0

        with patch("grader.run.poll_wallets", exhaust_wallets):
            meta = run(self.root / "a", self.now, 55, client, discover, seed=lambda: [], live=True)
        self.assertEqual(limits, [450] * 4)
        self.assertEqual(meta["candles_processed"], 2)

    def test_failure_cannot_publish_partial_files_or_advance_the_saved_state(self):
        current = self.root / "current"
        before = {p.relative_to(current): p.read_bytes() for p in current.rglob("*") if p.is_file()}

        def abort(stage, *args, **kwargs):
            store.save_meta(stage, {"errors": ["candles unavailable"], "weight_used": 0})
            return json.loads((stage / "meta.json").read_bytes())

        with self.assertRaisesRegex(ValueError, "incomplete"):
            publish_minute(self.root, self.now, abort)
        self.assertEqual(current.readlink(), Path("a"))
        self.assertEqual(before, {p.relative_to(current): p.read_bytes() for p in current.rglob("*") if p.is_file()})
        self.assertEqual(publish_minute(self.root, self.now, self.grade)["candles_processed"], 2)
