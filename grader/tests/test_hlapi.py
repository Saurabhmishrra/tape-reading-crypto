import json
import unittest
from urllib.error import HTTPError

from grader.discover import wallets_from_trade_msg
from grader.hlapi import InfoClient, stream_leaderboard


class FakeClock:
    now = 100.0

    def __init__(self):
        self.waits = []

    def clock(self):
        return self.now

    def sleep(self, time):
        self.waits.append(time)
        self.now += time


class ApiTests(unittest.TestCase):
    def test_sliding_window(self):
        t = FakeClock()
        api = InfoClient(lambda request: request, t.clock, t.sleep, 90)
        for _ in range(46):
            api.clearinghouse("0xabc")
        self.assertEqual(t.waits, [60])
        self.assertEqual(api.weight_used, 92)

    def test_retries_429_and_counts_both_attempts(self):
        t = FakeClock()
        def transport(body):
            if not t.waits:
                raise HTTPError("", 429, "", {}, None)
            return body
        api = InfoClient(transport, t.clock, t.sleep)
        self.assertEqual(api.clearinghouse("0xabc")["user"], "0xabc")
        self.assertEqual(t.waits, [1])
        self.assertEqual(api.weight_used, 4)

    def test_streaming_leaderboard_filters_and_handles_split_rows(self):
        def wallet(ch, value, pnl):
            return dict(ethAddress="0x" + ch * 40, accountValue=str(value),
                        windowPerformances=[["allTime", {"pnl": str(pnl)}]])
        rows = [wallet("1", 300_000, 33), wallet("2", 9000, 12), wallet("3", 400_000, -5)]
        body = json.dumps({"leaderboardRows": rows})
        result = stream_leaderboard(lambda: (body[i:i+19] for i in range(0, len(body), 19)), top_n=1)
        self.assertEqual(result, [("0x" + "3" * 40, 400_000, -5)])

    def test_trade_wallets_filtered_by_coin_and_size(self):
        a, b = "0x" + "a" * 40, "0x" + "b" * 40
        trade = {"coin": "BTC", "sz": "1.5", "px": "76000", "users": [a, b]}
        self.assertEqual(wallets_from_trade_msg({"channel": "trades", "data": [trade]}), {a, b})
        self.assertFalse(wallets_from_trade_msg({"channel": "trades", "data": [dict(trade, sz=".001")]}))
