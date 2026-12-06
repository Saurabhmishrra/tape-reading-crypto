import copy
import json
import unittest
from pathlib import Path

from grader import contract

FIX = Path(__file__).resolve().parents[2] / "contract" / "fixtures"
KINDS = {
    "levels_latest": "levels_latest.json",
    "scorecard": "scorecard.json",
    "meta": "meta.json",
    "episode_row": "episode_row.json",
}


def load(kind):
    return json.loads((FIX / KINDS[kind]).read_text())


class FixtureTests(unittest.TestCase):
    def test_each_fixture_validates(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                self.assertEqual(contract.validate(kind, load(kind)), [])

    def test_levels_cover_every_btc_type(self):
        types = {l["type"] for l in load("levels_latest")["coins"]["BTC"]["levels"]}
        self.assertEqual(types, {"liq_cluster", "stop_cluster", "forced_flow", "tp_cluster",
                                 "stop_pool", "pivot", "round", "wall"})

    def test_scorecard_has_pooled_split_and_too_few(self):
        rows = load("scorecard")["rows"]
        self.assertTrue(any(r["side"] == "*" and r["bucket"] == "*" for r in rows))
        self.assertTrue(any(r["side"] != "*" and r["bucket"] != "*" for r in rows))
        self.assertTrue(any(r["verdict"] == "too_few" and r["ci"] is None for r in rows))


class NegativeTests(unittest.TestCase):
    def test_missing_verdict_named(self):
        sc = load("scorecard")
        del sc["rows"][0]["verdict"]
        errs = contract.validate("scorecard", sc)
        self.assertTrue(any("verdict" in e for e in errs), errs)

    def test_bad_enum_and_type(self):
        sc = load("scorecard")
        sc["rows"][0]["verdict"] = "maybe"
        sc["rows"][0]["n"] = "ten"
        errs = contract.validate("scorecard", sc)
        self.assertTrue(any("verdict" in e for e in errs))
        self.assertTrue(any("'n'" in e or ".n" in e for e in errs))

    def test_bool_is_not_number(self):
        m = load("meta")
        m["orders_polled"] = True
        self.assertTrue(contract.validate("meta", m))

    def test_level_checks(self):
        lv = load("levels_latest")
        lv["coins"]["BTC"]["levels"][0]["side"] = "up"
        lv["coins"]["BTC"]["levels"][1].pop("price")
        lv["coins"]["BTC"]["levels"][2]["source"] = "other"
        self.assertEqual(len(contract.validate("levels_latest", lv)), 3)

    def test_ci_shape(self):
        sc = load("scorecard")
        sc["rows"][0]["ci"] = [1]
        self.assertTrue(contract.validate("scorecard", sc))

    def test_unknown_kind_and_non_dict(self):
        self.assertTrue(contract.validate("nope", {}))
        self.assertTrue(contract.validate("meta", []))

    def test_episode_row_enums(self):
        e = copy.deepcopy(load("episode_row"))
        e["label"] = "won"
        e["status"] = "open"
        self.assertEqual(len(contract.validate("episode_row", e)), 2)

    def test_row_scope_only_everyone_pnl_null(self):
        sc = load("scorecard")
        for bad in ("-", "*"):
            sc["rows"][0]["scope"] = bad
            self.assertTrue(contract.validate("scorecard", sc), bad)
        sc["rows"][0]["scope"] = None
        self.assertEqual(contract.validate("scorecard", sc), [])

    def test_levels_coins_must_be_object(self):
        lv = load("levels_latest")
        lv["coins"] = None
        self.assertTrue(contract.validate("levels_latest", lv))

    def test_unknown_extra_key_rejected(self):
        m = load("meta")
        m["surprise"] = 1
        self.assertTrue(contract.validate("meta", m))


class BucketTests(unittest.TestCase):
    def test_labels(self):
        self.assertEqual(contract.bucket_label("wall", "BTC", 30e6), "25-50M")
        self.assertEqual(contract.bucket_label("wall", "ETH", 9e6), "<10M")
        self.assertEqual(contract.bucket_label("pivot", "BTC", None), "all")
        self.assertEqual(contract.bucket_label("wall", "BTC", 60e6), "50M+")
        self.assertEqual(contract.bucket_label("wall", "BTC", 50e6), "50M+")
        self.assertEqual(contract.bucket_label("wall", "BTC", 25e6), "25-50M")
        self.assertEqual(contract.bucket_label("liq_cluster", "ETH", 20e6), "16-40M")
        self.assertEqual(contract.bucket_label("tp_cluster", "BTC", 10e6), "<20M")
        self.assertEqual(contract.bucket_label("forced_flow", "ETH", 50e6), "40M+")
        self.assertEqual(contract.bucket_label("round", "ETH", 5e6), "all")
        self.assertEqual(contract.bucket_label("stop_pool", "BTC", None), "all")


if __name__ == "__main__":
    unittest.main()
