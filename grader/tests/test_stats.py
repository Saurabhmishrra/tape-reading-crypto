import sqlite3
import unittest
from pathlib import Path

from grader.contract import validate
from grader.stats import block_of, pair_up, bootstrap, scorecard, held, holdout_k, purged_block_sums

H6 = 6 * 3600 * 1000
NOW = 1_796_558_400_000
NOW_B = NOW // H6 - 100
ROOT = Path(__file__).resolve().parents[2]
DB = ROOT / "reference" / "tape_reader_alerts_20261206.db"


def real(id, label, block=0, **kw):
    r = {"id": id, "parent_id": None, "placebo": False, "coin": "BTC", "type": "forced_flow",
         "scope": "everyone", "side": "support", "bucket": "40-80M", "level": 100.0, "far": 99.0,
         "ref_px": 101.0, "open_ms": block * H6 + 1000, "close_ms": block * H6 + 2000, "label": label,
         "touched": True, "swept_ms": None, "rev15_bps": None, "rev60_bps": None, "mfe15_bps": 0.0,
         "mae15_bps": 0.0, "mfe60_bps": 0.0, "mae60_bps": 0.0, "snapshot_age_s": None, "status": "closed"}
    r.update(kw)
    return r


def plac(id, parent, label, block=0, **kw):
    return real(id, label, block, parent_id=parent, placebo=True, **kw)


def const_pairs(blocks, d):
    return [(b, d, {}) for b in range(blocks)]


def old_new_pairs(n_old, d_old, n_new, d_new):
    return [(b, d_old, {}) for b in range(n_old)] + [(n_old + b, d_new, {}) for b in range(n_new)]


def rows_for(n_pairs, blocks, d=0.4, base_block=NOW_B, **kw):
    """n_pairs reals (all held), each with 5 placebos of which 3 held -> d = 0.4."""
    rows = []
    for i in range(n_pairs):
        b = base_block + i % blocks
        rid = "r%d_%s" % (i, kw.get("tag", ""))
        rows.append(real(rid, "held", b, **{k: v for k, v in kw.items() if k != "tag"}))
        for j in range(5):
            rows.append(plac("%s_p%d" % (rid, j), rid, "held" if j < 3 else "none", b,
                             **{k: v for k, v in kw.items() if k != "tag"}))
    return rows


def mixed_rows():
    return (rows_for(30, 15, tag="a") + rows_for(12, 6, tag="b", coin="ETH", type="pivot", scope=None,
                                                  bucket="all", side="resistance", far=None))


class StatsTests(unittest.TestCase):
    def test_block_of(self):
        self.assertEqual((block_of(0), block_of(H6 - 1), block_of(H6)), (0, 0, 1))

    def test_pair_up_by_parent(self):
        pairs = pair_up([real("r1", "held"), plac("p1", "r1", "none"), plac("p2", "r1", "held"), real("r2", "held")])
        self.assertEqual([round(p[1], 3) for p in pairs], [0.5])

    def test_held(self):
        self.assertTrue(held({"label": "front_run_hold"}))
        self.assertFalse(held({"label": "broken"}))

    def test_too_few_blocks(self):
        out = bootstrap(const_pairs(blocks=9, d=0.4))
        self.assertEqual((out["verdict"], out["ci"]), ("too_few", None))

    def test_beats(self):
        self.assertEqual(bootstrap(const_pairs(20, +0.4))["verdict"], "beats")

    def test_worse(self):
        self.assertEqual(bootstrap(const_pairs(20, -0.4))["verdict"], "worse")

    def test_not_confirmed(self):
        self.assertEqual(bootstrap(old_new_pairs(14, 0.4, 6, -0.4))["verdict"], "not_confirmed")

    def test_holdout_k(self):
        self.assertEqual([holdout_k(n) for n in (2, 5, 10)], [1, 2, 3])

    def test_confirmed_needs_n20(self):
        row = scorecard(rows_for(n_pairs=10, blocks=10), NOW)["rows"][0]
        self.assertEqual((row["verdict"], row["confirmed"]), ("beats", False))

    def test_scorecard_marks_exploratory_and_confirmed_per_r16(self):
        short = scorecard(rows_for(n_pairs=10, blocks=10), NOW)["rows"]
        self.assertTrue(all(not r["exploratory"] and not r["confirmed"] for r in short))
        flat = scorecard(rows_for(n_pairs=44, blocks=44), NOW)["rows"]  # identical block means: never confirmed
        self.assertTrue(all(r["verdict"] == "beats" and r["exploratory"] and not r["confirmed"] for r in flat))
        varied = [dict(r, label="none") if r["id"].endswith("_p0") and int(r["id"].split("_")[0][1:]) % 7 == 0 else r
                  for r in rows_for(n_pairs=100, blocks=100)]
        card = scorecard(varied, NOW)
        self.assertTrue(all(r["verdict"] == "beats" and r["exploratory"] and r["confirmed"] for r in card["rows"]))
        self.assertEqual(validate("scorecard", card), [])

    def test_purge_includes_placebo_windows_and_drops_overlapping_pairs(self):
        block = NOW_B
        rows = rows_for(3, 1, base_block=block)
        # One candidate crosses via a placebo, and the other two share the same outcome window.
        rows[1]["close_ms"] = (block + 1) * H6 + 1000
        placebos = {r["id"]: [p for p in rows if p["parent_id"] == r["id"]] for r in rows if not r["placebo"]}
        result = purged_block_sums(pair_up(rows), placebos)
        self.assertEqual(result, [[block, 0.4, 1]])

    def test_reference_source_keeps_its_original_rule(self):
        rows = scorecard(rows_for(n_pairs=44, blocks=44), NOW, source="tape_reader")["rows"]
        self.assertTrue(all(r["confirmed"] and "exploratory" not in r for r in rows))

    def test_scorecard_has_pooled_rows_and_validates(self):
        sc = scorecard(mixed_rows(), NOW)
        self.assertTrue(any(r["side"] == "*" and r["bucket"] == "*" for r in sc["rows"]))
        self.assertEqual(validate("scorecard", sc), [])
        self.assertEqual({r["scope"] for r in sc["rows"]}, {"everyone", None})

    def test_scope_never_pooled(self):
        rows = rows_for(12, 6, tag="a", scope="everyone") + rows_for(12, 6, tag="b", scope="pnl")
        sc = scorecard(rows, NOW)
        pooled = [r for r in sc["rows"] if r["side"] == "*" and r["bucket"] == "*"]
        self.assertEqual(sorted(r["scope"] for r in pooled), ["everyone", "pnl"])
        self.assertTrue(all(r["n"] == 12 for r in pooled))

    def test_window_and_status(self):
        old = rows_for(12, 6, tag="old", base_block=0)  # open_ms ~ 1970, outside window
        stale = [dict(r, status="stale") for r in rows_for(12, 6, tag="st", base_block=NOW_B)]
        self.assertEqual(scorecard(old + stale, NOW)["rows"], [])

    def test_swept_share(self):
        rows = []
        for i in range(4):
            rid = "r%d" % i
            rows.append(real(rid, "swept" if i < 2 else "held", type="stop_cluster", swept_ms=5 if i < 2 else None,
                             rev15_bps=10.0 + i if i < 2 else None))
            for j in range(3):
                rows.append(plac("%s_%d" % (rid, j), rid, "swept" if (i, j) == (0, 0) else "none",
                                 type="stop_cluster"))
        rows = [dict(r, open_ms=NOW - 1000) for r in rows]
        row = [r for r in scorecard(rows, NOW)["rows"] if r["side"] == "*"][0]
        self.assertEqual((row["swept_real"], round(row["swept_placebo"], 4)), (0.5, 0.0833))
        self.assertEqual(row["rev15_median_bps"], 10.5)

    def test_non_far_types_have_null_swept(self):
        row = scorecard(rows_for(12, 6, type="pivot", scope=None, bucket="all", far=None), NOW)["rows"][0]
        self.assertIsNone(row["swept_real"])
        self.assertIsNone(row["pulled_share"])

    def test_liq_and_tp_clusters_have_null_swept(self):
        for typ in ("liq_cluster", "tp_cluster"):
            rows = rows_for(12, 6, type=typ)
            rows = [dict(r, swept_ms=5, rev15_bps=1.0, rev60_bps=2.0) for r in rows]
            for row in scorecard(rows, NOW)["rows"]:
                for k in ("swept_real", "swept_placebo", "rev15_median_bps", "rev60_median_bps"):
                    self.assertIsNone(row[k], (typ, k))

    def test_wall_pulled_share(self):
        rows = [real("r%d" % i, "pulled" if i == 0 else "held", type="wall", scope=None, far=None,
                     open_ms=NOW - 1000) for i in range(4)]
        rows += [plac("p%d" % i, "r%d" % i, "none", type="wall", scope=None, far=None, open_ms=NOW - 1000)
                 for i in range(4)]
        row = [r for r in scorecard(rows, NOW)["rows"] if r["side"] == "*"][0]
        self.assertEqual(row["pulled_share"], 0.25)


@unittest.skipUnless(DB.exists(), "reference DB absent")
class ReferenceTests(unittest.TestCase):
    def test_reference_db(self):
        import json, tempfile
        from grader import reference
        out = Path(tempfile.mkdtemp()) / "ref.json"
        reference.main(["--db", str(DB), "--out", str(out)])
        sc = json.loads(out.read_text())
        self.assertEqual(validate("scorecard", sc), [])
        self.assertEqual(sc["source"], "tape_reader")
        rows = [r for r in sc["rows"] if (r["coin"], r["type"], r["scope"], r["side"], r["bucket"]) ==
                ("BTC", "forced_flow", "everyone", "*", "*")]
        self.assertEqual(len(rows), 1)
        self.assertGreaterEqual(rows[0]["n"], 20)
        self.assertNotIn("whale_vwap", {r["type"] for r in sc["rows"]})


if __name__ == "__main__":
    unittest.main()
