import json
import os
import sqlite3
import tempfile
import unittest
import time
from contextlib import closing
from unittest.mock import patch
from urllib.error import HTTPError

from grader import markets, oi_history
from grader.market_service import publication
from grader.oi_history import binance_selected, complete_rows, selections


def recorded():
    """A database written while Hyperliquid was stored both-sided."""
    db = sqlite3.connect(":memory:")
    db.execute(oi_history.SCHEMA)
    db.execute(oi_history.COMPONENTS)
    mixed, plain = "bybit_perp:BTC,hyperliquid_perp:BTC", "bybit_perp:LTC"
    db.executemany("INSERT INTO samples VALUES (?, ?, ?, ?)",
                   [("BTC", mixed, 60_000, 700.0), ("BTC", mixed, 120_000, 900.0), ("LTC", plain, 60_000, 50.0)])
    db.executemany("INSERT INTO components VALUES (?, ?, ?, ?)", [
        ("BTC", mixed, 60_000, json.dumps({"bybit_perp": [3, 100], "hyperliquid_perp": [4, 100]})),
        ("LTC", plain, 60_000, json.dumps({"bybit_perp": [5, 10]}))])
    return db


class OneSidedUpgradeTests(unittest.TestCase):
    def test_stored_hyperliquid_amounts_are_halved_once(self):
        with closing(recorded()) as db:
            for _ in range(2):  # every restart runs it
                with db:
                    oi_history.halve_hyperliquid(db)
                # The 120000 row has no per-venue amounts, so it cannot be corrected and goes.
                self.assertEqual(db.execute("SELECT coin,t,usd FROM samples ORDER BY coin").fetchall(),
                                 [("BTC", 60_000, 500.0), ("LTC", 60_000, 50.0)])
                self.assertEqual([json.loads(row[0]) for row in db.execute("SELECT legs FROM components ORDER BY coin")],
                                 [{"bybit_perp": [3, 100], "hyperliquid_perp": [2, 100]}, {"bybit_perp": [5, 10]}])

    def test_rows_recorded_after_the_upgrade_are_left_alone(self):
        with closing(recorded()) as db, db:
            oi_history.halve_hyperliquid(db)
            db.execute("INSERT INTO samples VALUES ('HYPE', 'hyperliquid_perp:HYPE', 60000, 80.0)")
            db.execute("INSERT INTO components VALUES ('HYPE', 'hyperliquid_perp:HYPE', 60000, ?)",
                       (json.dumps({"hyperliquid_perp": [8, 10]}),))
            oi_history.halve_hyperliquid(db)
            self.assertEqual(db.execute("SELECT usd FROM samples WHERE coin='HYPE'").fetchone(), (80.0,))

    def test_one_sided_history_has_its_own_version(self):
        # A page that still counts Hyperliquid twice must not join these points to its own.
        with tempfile.TemporaryDirectory() as scratch, patch.object(oi_history, "DB", os.path.join(scratch, "oi.sqlite3")):
            with closing(sqlite3.connect(oi_history.DB)) as db:
                db.execute(oi_history.SCHEMA)
                db.execute(oi_history.COMPONENTS)
            def version(path):
                request, sent = oi_history.History.__new__(oi_history.History), []
                request.path, request.respond = path, sent.append
                request.do_GET()
                return sent[0]["version"]
            self.assertEqual((version("/BTC"), version("/latest")), (2, 1))


class SharedOiTests(unittest.TestCase):
    def test_exact_contracts_and_full_coverage(self):
        basket = {"BTC": {"binance_perp": "BTC", "deribit_perp": "BTC"}}
        prices = {("binance_perp", "BTC"): 10, ("deribit_perp", "BTC_USDC"): 4}
        self.assertEqual(list(complete_rows(basket, prices, 60000)), [])
        prices["deribit_perp", "BTC"] = 5
        self.assertEqual(list(complete_rows(basket, prices, 60000)),
                         [("BTC", "binance_perp:BTC,deribit_perp:BTC", 60000, 15)])

    def test_expanded_publication_preserves_legacy_basket(self):
        def row(coin, oi):
            return {"coin": coin, "oi_usd": oi, "feeds": {"bybit_perp": {"wire": coin}}}
        original = {"version": 1, "markets": [row("BTC", 50_000_000), row("SOL", 10_000_001)]}
        catalog = publication(original)
        self.assertEqual([m["coin"] for m in catalog["markets"]], ["BTC"])
        self.assertEqual([m["coin"] for m in catalog["additional_markets"]], ["SOL"])
        self.assertEqual(selections(catalog), selections(original))

    def test_deadline_skips_calls_that_cannot_finish(self):
        with patch("grader.oi_history.markets.read", return_value=[]) as read:
            self.assertEqual(binance_selected({"BTC", "SOL"}, time.monotonic() + 5), {})
            self.assertEqual(read.call_count, 1)

    def test_rate_limit_stops_queued_calls_and_retains_completed_venues(self):
        now = int(time.time() * 1000)
        prices = [{"symbol": "BTCUSDT", "markPrice": "50000", "time": now}]
        amount = {"symbol": "BTCUSDT", "openInterest": "100", "time": now}
        limited = HTTPError(markets.BINANCE, 429, "limited", {}, None)
        with patch("grader.oi_history.markets.read", side_effect=[prices, amount, limited]) as read:
            self.assertEqual(binance_selected({"SOL", "ETH", "BTC", "PEPE"}),
                             {("binance_perp", "BTC"): (5_000_000, 50_000)})
            self.assertEqual(read.call_count, 3)
