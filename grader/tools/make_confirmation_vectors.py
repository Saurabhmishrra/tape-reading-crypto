"""Write contract/fixtures/confirmation_vectors.json: seeded cases for the shared confirmation rule (R16, R18).

Run from the repo root: .venv/bin/python -m grader.tools.make_confirmation_vectors
Each case holds scorecard rows, their per-block sums ([block, sum of d, count]) and the expected flags. Python
(grader/stats.py confirm) and TypeScript (web/src/grade/confirmation.ts confirm) must both reproduce them.
"""
import json
from pathlib import Path
import random

from grader.stats import confirm, row_key

FIRST_BLOCK = 7_000_000 // 4  # an arbitrary run of consecutive 6-hour block ids
COMMENT = ("Python (grader/stats.py) and TypeScript (web/src/grade/confirmation.ts) share the rule and this data but "
           "not the RNG stream: the discovery bootstrap uses random.Random(1) in Python and mulberry32(1) in "
           "TypeScript, so `exploratory` flags can differ on borderline rows. Cases with exact `expected` flags are "
           "built so that every row is far from a threshold; the noise cases b and f assert `confirmed` only (plus "
           "max_confirmed_total) and an `expected_exploratory_count_range` that both languages satisfy.")
OUT = Path(__file__).resolve().parents[2] / "contract" / "fixtures" / "confirmation_vectors.json"


def pair_d(rnd, p_real, p_placebo):
    """One pair: held(real) minus the mean held rate of its 3 placebos, as in the grader."""
    return (rnd.random() < p_real) - sum(rnd.random() < p_placebo for _ in range(3)) / 3


def row(index, n):
    return {"coin": "BTC", "type": "forced_flow", "scope": "everyone", "side": "*", "bucket": f"case{index}", "n": n}


def make_blocks(rnd, n_blocks, per_block, effect_by_block):
    """Per-block [block, sum, count]. effect_by_block(i) -> (p_real, p_placebo)."""
    out = []
    for i in range(n_blocks):
        pr, pp = effect_by_block(i)
        out.append([FIRST_BLOCK + i, round(sum(pair_d(rnd, pr, pp) for _ in range(per_block)), 6), per_block])
    return out


def single(name, index, blocks, expected, n=None):
    r = row(index, n if n is not None else sum(b[2] for b in blocks))
    return {"name": name, "rows": [r], "blocks": {row_key(r): blocks}, "expected": [expected]}


def build():
    rnd = random.Random(1)
    cases = []
    # (a) a true +20 pt effect: held 60% for real levels, 40% for placebos; 3,500 pairs over 100 blocks.
    cases.append(single("a_true_effect_confirmed", 1, make_blocks(rnd, 100, 35, lambda i: (.6, .4)),
                        {"exploratory": True, "confirmed": True}))
    # (b) pure noise: 186 rows, real and placebo both held 50%. No row may be confirmed.
    rows, blocks = [], {}
    for i in range(186):
        b = make_blocks(rnd, 36, 6, lambda _: (.5, .5))
        r = row(100 + i, sum(x[2] for x in b))
        rows.append(r)
        blocks[row_key(r)] = b
    cases.append({"name": "b_186_noise_rows_none_confirmed", "rows": rows, "blocks": blocks,
                  "expected": [{"confirmed": False} for _ in rows]})
    # (c) discovery interval includes 0: noise, checked below.
    cases.append(single("c_discovery_includes_zero", 2, make_blocks(random.Random(21), 40, 35, lambda i: (.5, .5)),
                        {"exploratory": False, "confirmed": False}))
    # (d) +20 pts in the oldest 70% of blocks, -20 pts in the newest 30%: exploratory but not confirmed.
    cases.append(single("d_holdout_opposite_sign", 3,
                        make_blocks(rnd, 40, 35, lambda i: (.6, .4) if i < 28 else (.4, .6)),
                        {"exploratory": True, "confirmed": False}))
    # (e) a strong effect but only 15 pairs.
    cases.append(single("e_n_below_20", 4, make_blocks(rnd, 15, 1, lambda i: (1, 0)),
                        {"exploratory": False, "confirmed": False}))
    # (f) a strong effect over only 9 blocks.
    cases.append(single("h_fewer_than_10_blocks", 5, make_blocks(rnd, 9, 20, lambda i: (.7, .3)),
                        {"exploratory": False, "confirmed": False}))
    # (f) false-confirm check: 5 seeds x 186 pure-noise rows (36-60 blocks x 6-10 pairs each), Holm per family of 186.
    rows, blocks = [], {}
    for seed in range(2, 7):
        frnd = random.Random(seed)
        for i in range(186):
            b = make_blocks(frnd, frnd.randrange(36, 61), frnd.randrange(6, 11), lambda _: (.5, .5))
            r = row(1000 * seed + i, sum(x[2] for x in b))
            rows.append(r)
            blocks[row_key(r)] = b
    cases.append({"name": "f_false_confirm_5x186_noise_rows", "rows": rows, "blocks": blocks, "family_size": 186,
                  "max_confirmed_total": 1, "expected": []})
    # (i) five identical positive held-out block means after a positive discovery: exploratory, never confirmed.
    cases.append(single("i_zero_variance_holdout", 7, [[FIRST_BLOCK + i, 2.0, 5] for i in range(17)],
                        {"exploratory": True, "confirmed": False}))
    # (g) a negative effect confirms on the negative side.
    cases.append(single("g_negative_effect_confirmed", 6, make_blocks(rnd, 100, 35, lambda i: (.4, .6)),
                        {"exploratory": True, "confirmed": True}))
    return cases


def run_case(case):
    """confirm() per family (the whole case unless it has family_size), returning all rows."""
    size = case.get("family_size") or len(case["rows"])
    out = []
    for i in range(0, len(case["rows"]), size):
        out += confirm([dict(r) for r in case["rows"][i:i + size]], case["blocks"])
    return out


def main():
    cases = build()
    for case in cases:  # the generator's own check: Python reproduces every expectation
        rows = run_case(case)
        for got, want in zip(rows, case["expected"]):
            assert all(got[k] == v for k, v in want.items()), (case["name"], row_key(got), got, want)
        if "max_confirmed_total" in case:
            total = sum(r["confirmed"] for r in rows)
            print(case["name"], "confirmed", total)
            assert total <= case["max_confirmed_total"], case["name"]
    for case in cases:
        if case["name"].startswith(("b_", "f_")):
            count = sum(r["exploratory"] for r in run_case(case))
            case["expected_exploratory_count_range"] = [int(count * .75), int(count * 1.25) + 1]
            print(case["name"], "exploratory", count, case["expected_exploratory_count_range"])
    OUT.write_text(json.dumps({"comment": COMMENT, "cases": cases}, separators=(",", ":")) + "\n")
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes, {len(cases)} cases)")


if __name__ == "__main__":
    main()
