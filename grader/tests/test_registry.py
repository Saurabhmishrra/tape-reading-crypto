from unittest import TestCase, mock

from grader import config as cfg
from grader.registry import Registry


class RegistryTests(TestCase):
    def test_positions_prioritize_top_and_fill_with_stalest_and_rotate_orders(self):
        r = Registry()
        now = 10000
        for idx in range(2200):
            r.add(f"w{idx}", now, 3000 - idx)
        r.record_positions("w500", {"BTC": (1, 100, None, 2500)}, now)
        polls = [r.choose(now) for _ in range(4)]
        self.assertTrue({f"w{i}" for i in range(500)} <= set(polls[0]["positions"]))
        self.assertNotIn("w500", polls[0]["positions"])
        self.assertEqual(set().union(*(set(p["orders"]) for p in polls)), {f"w{i}" for i in range(500)})

    def test_expiry_cap_and_old_positions(self):
        r = Registry()
        r.add("old", 0, 10_000)
        for idx in range(6):
            r.add(str(idx), cfg.REGISTRY_EXPIRY_MS, idx)
        with mock.patch.object(cfg, "REGISTRY_LIMIT", 3):
            r.expire(cfg.REGISTRY_EXPIRY_MS)
        self.assertEqual(set(r.wallets), {"3", "4", "5"})
        r.record_positions("5", {"BTC": (1, 100, None, 100)}, cfg.REGISTRY_EXPIRY_MS)
        self.assertIn("5", r.wallets_for_map(cfg.REGISTRY_EXPIRY_MS + cfg.POSITION_MAX_AGE_MS))
        self.assertNotIn("5", r.wallets_for_map(cfg.REGISTRY_EXPIRY_MS + cfg.POSITION_MAX_AGE_MS + 1))

    def test_stream_only_wallets_expire_sooner_unless_they_hold_a_position(self):
        r = Registry()
        r.add("stream_flat", 0, src="stream")
        r.add("stream_held", 0, src="stream")
        r.record_positions("stream_held", {"BTC": (1, 100, None, 100)}, 0)
        r.add("seed", 0, 150_000)
        r.add("both", 0, src="stream")
        r.add("both", 0, 150_000)  # a leaderboard sighting removes the stream mark
        r.expire(cfg.STREAM_EXPIRY_MS - 1)
        self.assertEqual(len(r.wallets), 4)
        r.expire(cfg.STREAM_EXPIRY_MS)
        self.assertEqual(set(r.wallets), {"stream_held", "seed", "both"})
        r.expire(cfg.REGISTRY_EXPIRY_MS)
        self.assertEqual(r.wallets, {})

    def test_old_state_without_src_loads_and_round_trips(self):
        old = {"wallets": {"w": {"seen_ms": 5, "value": 1, "pnl": None, "pnl_ms": None, "positions": {},
                                 "position_ms": None, "triggers": [], "order_ms": None}}, "rotation": 1, "seed_ms": 3}
        r = Registry(old)
        r.add("w", 9, src="stream")
        self.assertNotIn("src", r.wallets["w"])
        r.expire(cfg.STREAM_EXPIRY_MS + 100)
        self.assertIn("w", r.wallets)
        self.assertEqual(Registry(r.to_state()).wallets, r.wallets)
