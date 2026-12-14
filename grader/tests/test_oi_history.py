import unittest
import time
from unittest.mock import patch
from urllib.error import HTTPError

from grader import markets
from grader.market_service import publication
from grader.oi_history import binance_selected, complete_rows, selections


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
