import unittest
from grader.oi_history import complete_rows


class SharedOiTests(unittest.TestCase):
    def test_exact_contracts_and_full_coverage(self):
        basket = {"BTC": {"binance_perp": "BTC", "deribit_perp": "BTC"}}
        prices = {("binance_perp", "BTC"): 10, ("deribit_perp", "BTC_USDC"): 4}
        self.assertEqual(list(complete_rows(basket, prices, 60000)), [])
        prices["deribit_perp", "BTC"] = 5
        self.assertEqual(list(complete_rows(basket, prices, 60000)),
                         [("BTC", "binance_perp:BTC,deribit_perp:BTC", 60000, 15)])
