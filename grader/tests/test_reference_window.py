import unittest

from grader.reference import data_window
from grader.stats import DAY_MS


class DataWindowTest(unittest.TestCase):
    def test_window_is_the_span_of_the_rows_not_the_lookback(self):
        start = 1_795_000_000_000
        rows = [{"open_ms": start + 3 * DAY_MS}, {"open_ms": start}, {"open_ms": start + 12 * DAY_MS}]
        now = start + 12 * DAY_MS
        self.assertEqual(data_window(rows, now), {"from_ms": start, "to_ms": now, "days": 12.0})

    def test_days_round_to_one_decimal(self):
        rows = [{"open_ms": 0}]
        self.assertEqual(data_window(rows, int(1.26 * DAY_MS))["days"], 1.3)


if __name__ == "__main__":
    unittest.main()
