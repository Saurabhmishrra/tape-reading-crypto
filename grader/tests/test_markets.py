import unittest
from unittest.mock import patch

from grader.markets import Contract, assemble, hyperliquid


class MarketCatalogTests(unittest.TestCase):
    def test_hyperliquid_open_interest_is_halved_to_one_side(self):
        # Hyperliquid counts the long and the short of every contract.
        reply = [{"universe": [{"name": "HYPE"}, {"name": "OLD", "isDelisted": True}]},
                 [{"openInterest": "10", "markPx": "60"}, {"openInterest": "5", "markPx": "1"}]]
        with patch("grader.markets.read", return_value=reply):
            [row] = hyperliquid()
        self.assertEqual((row.wire, row.oi, row.price), ("HYPE", 300, 60))

    def test_uses_cumulative_one_sided_oi_and_merges_known_contract_lots(self):
        rows = [
            Contract("binance_perp", "1000PEPE", "1000PEPE", 0.004, 31_000_000),
            Contract("binance_perp", "1000PEPE", "1000PEPE", 0.004, 31_000_000),
            Contract("hyperliquid_perp", "kPEPE", "kPEPE", 0.004, 20_000_000),
            Contract("okx_perp", "SOL", "SOL", 100, 49_000_000),
            Contract("okx_perp", "EDGE", "EDGE", 1, 10_000_000),
            Contract("okx_perp", "TINY", "TINY", 1, 9_999_999),
        ]
        result = assemble(rows, {"coinbase_spot": {"PEPE"}, "kraken_spot": {"SOL"}}, 100)
        [market, sol] = result["markets"]
        self.assertEqual(sol["coin"], "SOL")
        self.assertIn("kraken_spot", sol["feeds"])
        self.assertEqual(market["coin"], "PEPE")
        self.assertEqual(market["oi_usd"], 51_000_000)
        self.assertAlmostEqual(market["price"], 0.000004)
        self.assertEqual(market["feeds"]["binance_perp"]["units"], 1000)
        self.assertEqual(market["feeds"]["hyperliquid_perp"]["wire"], "kPEPE")
        self.assertIn("coinbase_spot", market["feeds"])
        self.assertNotIn("kraken_spot", market["feeds"])

    def test_ticker_collisions_do_not_mix_books_or_inflate_oi(self):
        rows = [Contract("bybit_perp", "META", "META", 687, 14e6),
                Contract("binance_perp", "QNT", "QNT", 116, 11e6),
                Contract("okx_perp", "QNT", "QNT", 51, 2e6)]
        meta, qnt = assemble(rows, {"coinbase_spot": {"META"}}, 100)["markets"]
        self.assertNotIn("coinbase_spot", meta["feeds"])
        self.assertNotIn("okx_perp", qnt["feeds"])
        self.assertEqual(qnt["oi_usd"], 11e6)
