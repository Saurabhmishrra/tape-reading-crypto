import json
import unittest

from grader.config import MINUTE_MS
from grader.contract import validate
from grader.episodes import EpisodeBook, placebo_levels

T0 = 1_800_000_000_000


def candle(minute, opened=100.2, high=100.25, low=100.1, close=100.2):
    return (T0 + minute * MINUTE_MS, opened, high, low, close)


def level(kind="round", far=None, side="support"):
    return {"coin": "BTC", "type": kind, "scope": None, "price": 100.0, "far": far,
            "side": side, "usd": None, "name": None}


def start(lv=None, snap_time=T0 - 1):
    snap = [{"snapshot_ms": snap_time, "levels": [lv or level()]}]
    book = EpisodeBook({"last_close": {"BTC": 101.0}, "last_t": {"BTC": T0 - MINUTE_MS}})
    book.process("BTC", [candle(0, 101, 101.2, 100.25, 100.8)], snap)
    return book, snap


class EpisodesTests(unittest.TestCase):
    def test_opens_when_low_enters_band_and_places_placebos(self):
        book, _ = start()
        ep = book.open_real()[0]
        self.assertAlmostEqual(ep.ref_px, 100.30)
        self.assertIsNone(ep.label)
        self.assertFalse(ep.touched)
        pl = [p.level for p in book.open_placebos(ep.id)]
        self.assertEqual(len(pl), 3)
        self.assertTrue(all(99.94 - 1e-9 <= x <= 100.06 + 1e-9 for x in pl))

    def test_snapshot_must_predate_candle(self):
        self.assertEqual(start(snap_time=T0)[0].open_real(), [])
        self.assertEqual(len(start()[0].open_real()), 1)

    def test_held_after_touch(self):
        book, snap = start()
        book.process("BTC", [candle(1, high=100.5, low=100.04)], snap)
        self.assertEqual(book.open_real()[0].label, "held")

    def test_adverse_first_break_wins(self):
        book, snap = start()
        book.process("BTC", [candle(1, high=100.5, low=99.89)], snap)
        self.assertEqual(book.open_real()[0].label, "broken")

    def test_front_run_hold(self):
        book, snap = start()
        book.process("BTC", [candle(1, high=100.5, low=100.08)], snap)
        self.assertEqual(book.open_real()[0].label, "front_run_hold")

    def test_far_types_never_break_and_sweep_past_far(self):
        book, snap = start(level("stop_cluster", 99.8))
        book.process("BTC", [candle(1, 100, 100.03, 99.85, 100)], snap)
        self.assertIsNone(book.open_real()[0].label)
        book.process("BTC", [candle(2, 100, 100.6, 99.79, 100)], snap)
        self.assertEqual(book.open_real()[0].label, "swept")

    def test_none_after_60_min_and_rows_validate(self):
        book, snap = start()
        rows = book.process("BTC", [candle(i) for i in range(1, 61)], snap)
        real = next(r for r in rows if not r["placebo"])
        self.assertEqual((real["label"], real["close_ms"]), ("none", T0 + 60 * MINUTE_MS))
        self.assertEqual(len(rows), 4)
        for r in rows:
            self.assertEqual(validate("episode_row", r), [])

    def test_swept_extends_window_and_records_rev(self):
        book, snap = start(level("forced_flow", 99.8))
        series = [candle(i) for i in range(1, 110)]
        series[49] = candle(50, high=100.3, low=99.79)
        book.process("BTC", series, snap)
        self.assertEqual(book.open_real()[0].ends_ms, T0 + 110 * MINUTE_MS)
        rows = book.process("BTC", [candle(110)], snap)
        real = next(r for r in rows if not r["placebo"])
        self.assertAlmostEqual(real["rev15_bps"], (100.2 - 99.79) / 99.79 * 10_000)
        self.assertAlmostEqual(real["rev60_bps"], real["rev15_bps"])

    def test_rearm_requires_1pct(self):
        book, snap = start()
        book.process("BTC", [candle(i) for i in range(1, 63)], snap)
        self.assertEqual(book.open_real(), [])
        book.process("BTC", [candle(63, 100.2, 101, 100.2, 101), candle(64)], snap)
        self.assertEqual(len(book.open_real()), 1)

    def test_resistance_placebos_above_and_width_kept(self):
        a = placebo_levels("abc", 100, 99.7, -1, 100.2)
        self.assertEqual(a, placebo_levels("abc", 100, 99.7, -1, 100.2))
        for px, far in a:
            self.assertGreater(px, 99.7)
            self.assertAlmostEqual(far - px, 0.2)

    def test_cluster_side_flip_skipped(self):
        self.assertEqual(start(level("liq_cluster", side="resistance"))[0].open_real(), [])

    def test_state_roundtrip_continues_open_episode(self):
        book, snap = start()
        restored = EpisodeBook(json.loads(json.dumps(book.to_state())))
        candles = [candle(i) for i in range(1, 61)]
        self.assertEqual(book.process("BTC", candles, snap), restored.process("BTC", candles, snap))
        self.assertEqual(book.to_state(), restored.to_state())

    def test_gap_marked_stale_and_no_lookahead_side(self):
        book, snap = start()
        rows = book.process("BTC", [candle(5)], snap)
        self.assertEqual({r["status"] for r in rows}, {"stale"})
        self.assertFalse(book.open_real())
