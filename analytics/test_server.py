import hashlib
import sqlite3
import unittest
from datetime import date, datetime, timedelta
from server import IST, SCHEMA, record, report


class AudienceTest(unittest.TestCase):
    def test_period_uniques_and_late_events_after_exclusion(self):
        with sqlite3.connect(":memory:") as db:
            db.executescript(SCHEMA)
            day = date(2026, 12, 10)
            a, b = [hashlib.sha256(x).digest() for x in (b"a", b"b")]
            record(db, day - timedelta(days=1), a, False)
            record(db, day, a, False)
            record(db, day, a, False)
            record(db, day, b, False)
            now = datetime.combine(day, datetime.min.time(), IST)
            self.assertIn(b"Last 7 days</th><td>2</td><td>4</td>", report(db, now))
            record(db, day, a, True)
            record(db, day, a, False)
            self.assertIn(b"Last 7 days</th><td>1</td><td>1</td>", report(db, now))
            self.assertEqual(db.execute("SELECT SUM(views) FROM daily").fetchone()[0], 1)
            report(db, now + timedelta(days=90))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM daily").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM excluded").fetchone()[0], 0)
