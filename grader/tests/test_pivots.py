from datetime import datetime, timezone
import unittest

from grader.config import DAY_MS, MINUTE_MS
from grader.pivots import levels_at

MONDAY = int(datetime(2026, 12, 7, tzinfo=timezone.utc).timestamp() * 1000)


class PivotTests(unittest.TestCase):
    def test_fibonacci_pivots_use_closed_yesterday(self):
        daily = [(MONDAY - DAY_MS, 100, 110, 90, 105), (MONDAY, 100, 999, 1, 500)]
        values = {r["name"]: r["price"] for r in levels_at("BTC", MONDAY, daily, [], 100)}
        for name, expected in {"P": 101.6667, "BC": 100, "TC": 103.3333, "R1": 109.3067,
                               "S1": 94.0267, "R2": 114.0267, "S2": 89.3067,
                               "R3": 121.6667, "S3": 81.6667}.items():
            self.assertAlmostEqual(values[f"daily {name}"], expected, places=4)

    def test_weekly_pivots_use_fibonacci_formula(self):
        week = [(MONDAY - i * DAY_MS, 100, 102 + i, 98 - i, 100) for i in range(5, 0, -1)]
        values = {r["name"]: r["price"] for r in levels_at("BTC", MONDAY, week, [], 100)
                  if r["name"] and r["name"].startswith("weekly ")}
        for name, expected in {"P": 100, "R1": 105.348, "S1": 94.652, "R2": 108.652,
                               "S2": 91.348, "R3": 114, "S3": 86}.items():
            self.assertAlmostEqual(values[f"weekly {name}"], expected, places=4)

    def test_weekly_uses_previous_utc_week_and_needs_five_days(self):
        week = [(MONDAY - i * DAY_MS, 100, 102 + i, 98 - i, 100) for i in range(5, 0, -1)]
        weekly = lambda days: {r["name"]: r["price"] for r in levels_at("BTC", MONDAY, days, [], 100)
                               if r["name"] and r["name"].startswith("weekly ")}
        self.assertFalse(weekly(week[:-1]))
        self.assertEqual(weekly(week)["weekly P"], 100)

    def test_round_numbers(self):
        self.assertEqual(
            [r["price"] for r in levels_at("BTC", MONDAY, [], [], 46_270)], [45_000, 46_000, 47_000])

    def test_equal_highs_appear_after_two_confirmed_swings_then_disappear_on_sweep(self):
        highs = [101, 102, 110.02, 104, 103, 110, 104, 103, 111]
        candles = [(MONDAY + (i * 15 + j) * MINUTE_MS, 100, h, 99, 100)
                   for i, h in enumerate(highs) for j in range(15)]
        complete = MONDAY + 8 * 15 * MINUTE_MS
        before = levels_at("BTC", complete, [], candles, 100)
        self.assertEqual([r["price"] for r in before if r["name"] == "EQH"], [110.02])
        self.assertEqual(before, levels_at("BTC", complete, [], candles[:120], 100))
        after = levels_at("BTC", complete + MINUTE_MS, [], candles, 100)
        self.assertFalse(any(r["name"] == "EQH" for r in after))
