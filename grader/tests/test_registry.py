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

    def test_map_requires_a_matching_position_at_poll_and_at_publication(self):
        from grader.hlmap import build_map, classify_orders

        r = Registry()
        r.add("w", 1)
        order = {"coin": "BTC", "isTrigger": True, "orderType": "Stop Market", "side": "A",
                 "triggerPx": "49000", "sz": "2", "reduceOnly": False}
        long = {"BTC": (2, 50000, None, 100000)}
        r.record_positions("w", long, 1)
        self.assertEqual(classify_orders([order], long), [])
        order["reduceOnly"] = True
        self.assertEqual(classify_orders([order], {}), [])
        r.record_orders("w", classify_orders([order], {}), 2)

        def total(now):
            return sum(build_map(r.wallets_for_map(now), {"BTC": 50000})["BTC"]["long_stop"])

        self.assertEqual(total(2), 0)
        r.record_orders("w", classify_orders([order], long), 3)
        self.assertEqual(total(3), 98000)
        self.assertEqual(total(2 + cfg.POSITION_MAX_AGE_MS), 0)
        r.record_positions("w", {"BTC": (-2, 50000, None, 100000)}, 4)
        self.assertEqual(total(4), 0)
        r.record_positions("w", long, 5)
        self.assertEqual(total(5), 0)
        r.record_positions("w", {"ETH": (1, 1400, None, 1400)}, 5)
        self.assertEqual(total(5), 0)

    def test_expire_observations_and_repoll_unverified_legacy_orders(self):
        r = Registry()
        r.add("w", 1)
        pos = {"BTC": (1, 50000, 48000, 50000)}
        order = dict(coin="BTC", kind="stop", side="long", px=49000, usd=49000)
        r.record_positions("w", pos, 1)
        r.record_orders("w", [order], 1)
        r.record_positions("w", pos, 2)
        self.assertTrue(r.wallets_for_map(1 + 15 * cfg.MINUTE_MS)["w"]["triggers"])
        self.assertFalse(r.wallets_for_map(2 + 15 * cfg.MINUTE_MS)["w"]["triggers"])
        self.assertEqual(r.wallets_for_map(3 + 15 * cfg.MINUTE_MS), {})
        state = r.to_state()
        self.assertEqual(Registry(state).wallets, r.wallets)
        del state["exit_rules"]
        self.assertEqual(Registry(state).wallets["w"]["triggers"], [])

    def test_old_state_without_src_loads_and_round_trips(self):
        old = {"wallets": {"w": {"seen_ms": 5, "value": 1, "pnl": None, "pnl_ms": None, "positions": {},
                                 "position_ms": None, "triggers": [], "order_ms": None}}, "rotation": 1, "seed_ms": 3}
        r = Registry(old)
        r.add("w", 9, src="stream")
        self.assertNotIn("src", r.wallets["w"])
        r.expire(cfg.STREAM_EXPIRY_MS + 100)
        self.assertIn("w", r.wallets)
        self.assertEqual(Registry(r.to_state()).wallets, r.wallets)
