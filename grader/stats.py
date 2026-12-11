# Adapted from tape_reader/digest.py
"""Statistics: real levels vs random placebo levels, paired, block-bootstrapped (spec section 8.2).

Pair = (block, d_held, real_row). d_held = held(real) - mean held(its closed placebos). Whole 6-hour blocks are
resampled; the verdict uses the older blocks as discovery and the newest 30% as holdout.
"""
import random
from math import exp, lgamma, log, sqrt
from collections import defaultdict

from .config import EPISODE_MS

H6_MS = 6 * 3600 * 1000
DAY_MS = 24 * 3600 * 1000
MIN_N = 20
MIN_HELDOUT_DAYS = 5
EMBARGO_BLOCKS = 1
BLOCKS_PER_DAY = 4
DAILY_VARIANCE_INFLATION = 3.0
FAR_TYPES = ("stop_cluster", "forced_flow")
BUCKETED = ("wall", "liq_cluster", "stop_cluster", "forced_flow", "tp_cluster")


def block_of(open_ms):
    return int(open_ms // H6_MS)


def held(row):
    return row["label"] in ("held", "front_run_hold")


def swept(row):
    return row["label"] == "swept" or row.get("swept_ms") is not None


def holdout_k(n_blocks):
    """Newest blocks held back: min(max(1, round(0.3 * n)), n - 1)."""
    return min(max(1, round(0.3 * n_blocks)), n_blocks - 1)


def excluded_from_hold(row):
    """A real wall labelled 'pulled' lost its size by cancellation before price came; placebos cannot be pulled,
    so such a pair says nothing about holding and is left out of the hold comparison."""
    return row["type"] == "wall" and row["label"] == "pulled"


def hold_pairs(pairs):
    return [p for p in pairs if not excluded_from_hold(p[2])]


def pair_up(rows):
    """One pair per real episode with at least one closed placebo (matched by parent_id)."""
    kids = defaultdict(list)
    for r in rows:
        if r.get("placebo") and r.get("parent_id") is not None and r.get("status", "closed") == "closed":
            kids[r["parent_id"]].append(r)
    out = []
    for r in rows:
        if r.get("placebo"):
            continue
        ps = kids.get(r["id"])
        if not ps:
            continue
        d = (1.0 if held(r) else 0.0) - sum(1.0 if held(p) else 0.0 for p in ps) / len(ps)
        out.append((block_of(r["open_ms"]), d, r))
    return out


def _draws(blocks, n_boot, seed):
    """Sorted pooled means when whole blocks (each [sum, n]) are resampled with replacement."""
    rnd = random.Random(seed)
    k = len(blocks)
    means = []
    for _ in range(n_boot):
        pick = rnd.choices(blocks, k=k)
        means.append(sum(b[0] for b in pick) / sum(b[1] for b in pick))
    means.sort()
    return means


def _boot(blocks, n_boot, seed):
    """95% interval of the pooled mean over block resamples."""
    means = _draws(blocks, n_boot, seed)
    return means[int(0.025 * n_boot)], means[int(0.975 * n_boot) - 1]


def bootstrap(pairs, n_boot=1000, seed=1, min_blocks=10, holdout_frac=0.3):
    """Returns {n, blocks, mean, ci, holdout_mean, verdict}. ci covers all blocks; the verdict uses the discovery
    (older) blocks' interval plus the holdout (newest) mean. ci and holdout_mean are None when too few blocks."""
    out = {"n": len(pairs), "blocks": 0, "mean": None, "ci": None, "holdout_mean": None, "verdict": "too_few"}
    if not pairs:
        return out
    blocks = {}
    for b, d, _ in pairs:
        s = blocks.setdefault(b, [0.0, 0])
        s[0] += d
        s[1] += 1
    ids = sorted(blocks)
    out["blocks"] = len(ids)
    out["mean"] = sum(d for _, d, _ in pairs) / len(pairs)
    if len(ids) < max(min_blocks, 2):
        return out
    k = min(max(1, round(holdout_frac * len(ids))), len(ids) - 1)
    disc, hold = [blocks[i] for i in ids[:len(ids) - k]], [blocks[i] for i in ids[len(ids) - k:]]
    out["ci"] = list(_boot([blocks[i] for i in ids], n_boot, seed))
    out["holdout_mean"] = sum(b[0] for b in hold) / sum(b[1] for b in hold)
    lo, hi = _boot(disc, n_boot, seed)
    h = out["holdout_mean"]
    if lo > 0 or hi < 0:
        up = lo > 0
        agrees = h > 0 if up else h < 0
        out["verdict"] = ("beats" if up else "worse") if agrees else "not_confirmed"
    else:
        out["verdict"] = "unclear"
    return out


def row_key(row):
    """Stable string key for a scorecard row; `-` stands for a null scope."""
    return "|".join("-" if row[k] is None else str(row[k]) for k in ("coin", "type", "scope", "side", "bucket"))


def _betacf(a, b, x):
    """Continued fraction for the incomplete beta function (modified Lentz)."""
    tiny = 1e-300
    qab, qap, qam = a + b, a + 1, a - 1
    c, d = 1.0, 1 - qab * x / qap
    d = 1 / (d if abs(d) > tiny else tiny)
    h = d
    for m in range(1, 300):
        m2 = 2 * m
        for aa in (m * (b - m) * x / ((qam + m2) * (a + m2)), -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))):
            d = 1 + aa * d
            d = 1 / (d if abs(d) > tiny else tiny)
            c = 1 + aa / c
            c = c if abs(c) > tiny else tiny
            delta = d * c
            h *= delta
        if abs(delta - 1) < 1e-14:
            break
    return h


def _inc_beta(a, b, x):
    """Regularized incomplete beta I_x(a, b)."""
    if x <= 0:
        return 0.0
    if x >= 1:
        return 1.0
    front = exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * log(x) + b * log(1 - x))
    if x < (a + 1) / (a + b + 2):
        return front * _betacf(a, b, x) / a
    return 1 - front * _betacf(b, a, 1 - x) / b


def t_sf(t, df):
    """P(T > t) for Student's t with df degrees of freedom."""
    tail = 0.5 * _inc_beta(df / 2, 0.5, df / (df + t * t))
    return tail if t > 0 else 1 - tail


def _p_t_test(means, direction):
    """One-sided t-tail on daily means, with variance inflation for residual serial dependence."""
    k = len(means)
    mean = sum(means) / k
    var = sum((m - mean) ** 2 for m in means) / (k - 1)
    if var <= 1e-24:
        return 1.0
    return t_sf(direction * mean / sqrt(DAILY_VARIANCE_INFLATION * var / k), k - 1)


def purged_block_sums(pairs, placebos):
    """Greedy chronological purging with outcome-independent maximum windows."""
    windows = []
    for block, effect, real in pairs:
        episodes = [real, *placebos[real["id"]]]
        start = min(row["open_ms"] for row in episodes)
        end = max(max(row["close_ms"], row["open_ms"] + EPISODE_MS * (2 if row.get("far") is not None else 1))
                  for row in episodes)
        windows.append((start, end, real["id"], block, effect))
    sums = {}
    last_end = -1
    for start, end, _, block, effect in sorted(windows):
        if start <= last_end or block_of(start) != block or block_of(end) != block:
            continue
        cell = sums.setdefault(block, [block, 0.0, 0])
        cell[1] += effect
        cell[2] += 1
        last_end = end
    return list(sums.values())


def daily_effects(held_out, split):
    days = defaultdict(list)
    first_day = (split + BLOCKS_PER_DAY - 1) // BLOCKS_PER_DAY
    for block, effect, n in held_out:
        day = block // BLOCKS_PER_DAY
        if day >= first_day:
            days[day].append(effect / n)
    return [sum(effects) / len(effects) for effects in days.values()]


def _holm(probabilities, alpha=0.05):
    for rank, (index, p_value) in enumerate(sorted(enumerate(probabilities), key=lambda row: row[1])):
        if p_value > alpha / (len(probabilities) - rank):
            break
        yield index


def confirm(rows, blocks, n_boot=1000, seed=1, min_blocks=10, alpha=0.05):
    """Discovery and held-out confirmation use purged six-hour blocks and a one-block embargo.

    Holdout is the newest 30% of blocks. Confirmation tests UTC-day effects (at least five days), with
    inflated variance and Holm across the discovery-selected rows.
    """
    pending = {}
    for index, row in enumerate(rows):
        row["exploratory"] = row["confirmed"] = False
        ordered = sorted(blocks.get(row_key(row), []))
        if row["n"] < MIN_N or len(ordered) < max(min_blocks, 2):
            continue
        cut = len(ordered) - holdout_k(len(ordered))
        split = ordered[cut][0]
        discovery = [[effect, n] for block, effect, n in ordered[:cut] if block < split - EMBARGO_BLOCKS]
        if not discovery:
            continue
        lo, hi = _boot(discovery, n_boot, seed)
        if lo > 0 or hi < 0:
            row["exploratory"] = True
            days = daily_effects(ordered[cut:], split)
            direction = 1 if lo > 0 else -1
            agrees = row.get("verdict", "beats" if direction > 0 else "worse") == ("beats" if direction > 0 else "worse")
            pending[index] = _p_t_test(days, direction) if agrees and len(days) >= MIN_HELDOUT_DAYS else 1.0
    keys = list(pending)
    for position in _holm([pending[i] for i in keys], alpha):
        rows[keys[position]]["confirmed"] = True
    return rows


def _median(xs):
    xs = sorted(xs)
    if not xs:
        return None
    m = len(xs) // 2
    return xs[m] if len(xs) % 2 else (xs[m - 1] + xs[m]) / 2


def _row(coin, typ, scope, side, bucket, all_pairs, plac_by_parent):
    pairs = hold_pairs(all_pairs)
    b = bootstrap(pairs)
    all_reals = [p[2] for p in all_pairs]
    reals = [p[2] for p in pairs]
    plcs = [q for r in reals for q in plac_by_parent[r["id"]]]
    d = b["mean"] if reals else 0.0
    held_real = sum(1.0 for r in reals if held(r)) / len(reals) if reals else 0.0
    row = {"coin": coin, "type": typ, "scope": scope, "side": side, "bucket": bucket,
           "n": b["n"], "blocks": b["blocks"], "held_real": round(held_real, 6),
           "held_placebo": round(held_real - d, 6), "d_held": round(d, 6),
           "ci": None if b["ci"] is None else [round(x, 6) for x in b["ci"]],
           "holdout_mean": None if b["holdout_mean"] is None else round(b["holdout_mean"], 6),
           "verdict": b["verdict"], "confirmed": b["verdict"] in ("beats", "worse") and b["n"] >= MIN_N,
           "swept_real": None, "swept_placebo": None, "rev15_median_bps": None, "rev60_median_bps": None,
           "pulled_share": None}
    if typ in FAR_TYPES and reals:
        row["swept_real"] = round(sum(swept(r) for r in reals) / len(reals), 6)
        row["swept_placebo"] = round(sum(swept(q) for q in plcs) / len(plcs), 6)
        hits = [r for r in reals if swept(r)]
        for key, col in (("rev15_median_bps", "rev15_bps"), ("rev60_median_bps", "rev60_bps")):
            m = _median([r[col] for r in hits if r.get(col) is not None])
            row[key] = None if m is None else round(m, 6)
    if typ == "wall":
        row["pulled_share"] = round(sum(r["label"] == "pulled" for r in all_reals) / len(all_reals), 6)
    return row


def scorecard(rows, now_ms, window_days=28, source="grader"):
    """Valid scorecard over closed rows opened within the window. Scope is a key (never pooled); side and bucket
    pool to "*". Per (coin, type, scope): pooled, per side, and for bucketed types per bucket and side x bucket."""
    start = now_ms - window_days * DAY_MS
    win = [r for r in rows if start <= r["open_ms"] <= now_ms and r.get("status", "closed") == "closed"]
    plac_by_parent = defaultdict(list)
    for r in win:
        if r.get("placebo") and r.get("parent_id") is not None:
            plac_by_parent[r["parent_id"]].append(r)
    groups = defaultdict(list)
    for p in pair_up(win):
        r = p[2]
        key = (r["coin"], r["type"], r["scope"])
        buck = r["bucket"] if r["type"] in BUCKETED else None
        groups[key + ("*", "*")].append(p)
        groups[key + (r["side"], "*")].append(p)
        if buck is not None:
            groups[key + ("*", buck)].append(p)
            groups[key + (r["side"], buck)].append(p)
    order = {"*": 0}
    keys = sorted(groups, key=lambda k: (k[0], k[1], k[2] or "", order.get(k[3], 1), k[3],
                                         order.get(k[4], 1), k[4]))
    out = [_row(*k, groups[k], plac_by_parent) for k in keys]
    if source != "tape_reader":
        per_block = {row_key(row): purged_block_sums(hold_pairs(groups[k]), plac_by_parent) for k, row in zip(keys, out)}
        confirm(out, per_block)
    return {"version": 1, "source": source, "generated_ms": now_ms,
            "window": {"from_ms": start, "to_ms": now_ms, "days": window_days}, "rows": out}
