"""Local QC cases. Run with python -m unittest grader.tests.test_qc_audit."""
import json
import math
import random
import unittest
from pathlib import Path

from grader.config import MINUTE_MS
from grader.episodes import EpisodeBook
from grader.health import assess
from grader.pivots import make_level


class GraderQC(unittest.TestCase):
    def test_future_candle_watermark_cannot_report_healthy(self):
        fixtures = Path(__file__).resolve().parents[2] / 'contract' / 'fixtures'
        def read(name):
            return json.loads((fixtures / (name + '.json')).read_text())
        meta, levels, scorecard = read('meta'), read('levels_latest'), read('scorecard')
        now = meta['run_ended_ms']
        meta['watermark_ms'] = now + 10 * MINUTE_MS
        scorecard['generated_ms'] = meta['run_started_ms']
        levels['generated_ms'] = now
        bundle = dict(version=1, run_ms=meta['run_started_ms'], meta=meta, levels=levels, scorecard=scorecard)
        try:
            result = assess(bundle, now)
        except ValueError:
            return
        self.assertNotEqual(result['status'], 'ok', result)

    def test_grade_restart_gap_and_overlap_match_one_pass_for_two_coins(self):
        start = 1_800_000_000_000
        for coin, mid in [('BTC', 50000), ('ETH', 2000)]:
            with self.subTest(coin=coin):
                rng = random.Random(212)
                candles = []
                for i in range(2016):
                    if i % 489 in (270, 271):
                        continue
                    move = 0.02 * math.sin(i / 23) + rng.uniform(-0.001, 0.001)
                    o = candles[-1][-1] if candles else mid
                    c = mid * (1 + move)
                    candles.append((start+i*MINUTE_MS, o, max(o,c)*1.001, min(o,c)*0.999, c))
                levels = [make_level(coin, 'round', mid*(1 + k/200), mid) for k in range(-5,6)]
                snaps = [{'snapshot_ms': start-1, 'levels': levels}]
                whole = EpisodeBook()
                expected = whole.process(coin, candles, snaps)
                restarted = EpisodeBook()
                rows = []
                for idx in range(0, len(candles), 37):
                    rows.extend(restarted.process(coin, candles[max(0,idx-2):idx+37], snaps))
                    restarted = EpisodeBook(json.loads(json.dumps(restarted.to_state())))
                self.assertGreater(len(rows), 100)
                self.assertTrue(any(r['status'] == 'stale' for r in rows))
                self.assertEqual(len(rows), len({r['id'] for r in rows}))
                self.assertEqual(rows, expected)
                self.assertEqual(restarted.to_state(), whole.to_state())
