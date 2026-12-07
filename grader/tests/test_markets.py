import unittest

from grader.markets import Contract, assemble


class MarketCatalogTests(unittest.TestCase):
    def test_uses_cumulative_one_sided_oi_and_merges_known_contract_lots(self):
        rows = [
            Contract("binance_perp", "1000PEPE", "1000PEPE", 0.004, 31_000_000),
            Contract("binance_perp", "1000PEPE", "1000PEPE", 0.004, 31_000_000),
            Contract("hyperliquid_perp", "kPEPE", "kPEPE", 0.004, 20_000_000),
            Contract("okx_perp", "SOL", "SOL", 100, 49_000_000),
        ]
        result = assemble(rows, {"coinbase_spot": {"PEPE"}, "kraken_spot": {"SOL"}}, 100)
        [market] = result["markets"]
        self.assertEqual(market["coin"], "PEPE")
        self.assertEqual(market["oi_usd"], 51_000_000)
        self.assertAlmostEqual(market["price"], 0.000004)
        self.assertEqual(market["feeds"]["binance_perp"]["units"], 1000)
        self.assertEqual(market["feeds"]["hyperliquid_perp"]["wire"], "kPEPE")
        self.assertIn("coinbase_spot", market["feeds"])
        self.assertNotIn("kraken_spot", market["feeds"])
