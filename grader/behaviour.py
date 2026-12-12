"""Descriptive first reactions. Only use complete, contemporaneous matched groups."""
from collections import defaultdict
from statistics import median
from . import config as cfg

HORIZONS = (1, 5, 15)


def middle(values):
    values = [x for x in values if x is not None]
    return round(median(values), 2) if values else None


def summarize(rows):
    first = [r for r in rows if r["label"] != "front_run_hold" and r["touched"]]
    breaks = [r for r in rows if r["label"] in ("broken", "swept")]
    observed = [r for r in breaks if r["reaction"]["reclaim"] is not None
                and r["close_ms"] - r["reaction"]["outcome_ms"] >= 5 * cfg.MINUTE_MS]
    holds = [r for r in rows if r["label"] in ("held", "front_run_hold")]
    uncertain = [r for r in rows if r["reaction"]["ambiguous"]]
    # Conservative hold-rate envelope. Do not assign a path to an ambiguous bar.
    certain = sum(not r["reaction"]["ambiguous"] for r in holds)
    out = dict(n=len(rows), front=sum(r["label"] == "front_run_hold" for r in rows),
               held=sum(r["label"] == "held" for r in rows), broken=len(breaks), touched_first=len(first),
               later=sum(r["label"] == "front_run_hold" and r["touched"] for r in rows),
               reclaim_n=len(observed), reclaimed=sum(r["reaction"]["reclaim"] for r in observed),
               ambiguous=len(uncertain), hold_range=[certain, certain+len(uncertain)],
               ordered=sum(r["reaction"]["ordered"] for r in rows), moves={})
    for label, group in (("front", [r for r in rows if r["label"] == "front_run_hold"]),
                         ("held", [r for r in rows if r["label"] == "held"]), ("broken", breaks),
                         ("reclaimed", [r for r in observed if r["reaction"]["reclaim"]])):
        key = "recovery_moves" if label == "reclaimed" else "moves"
        moves = [r["reaction"] for r in group]
        results = {}
        for m in HORIZONS:
            pairs = [r[key][str(m)] for r in moves if str(m) in r[key]]
            results[str(m)] = [len(pairs), middle(p[0] for p in pairs), middle(p[1] for p in pairs)]
        delays = [r["reaction"]["elapsed"] for r in group]
        if label == "reclaimed":
            delays = [r["reaction"]["reclaim_min"] for r in group]
        out["moves"][label] = {"median_min": middle(delays), "horizons": results}
    return out


def behaviour(rows, now_ms):
    families = defaultdict(list)
    by_parent = defaultdict(list)
    for r in rows:
        if not (r.get("reaction") and r["status"] == "closed" and
                now_ms - cfg.WINDOW_DAYS * cfg.DAY_MS <= r["open_ms"] <= now_ms):
            continue
        if r["type"] in cfg.CLUSTER_TYPES and not 0 < (r["snapshot_age_s"] or 0) <= cfg.CLUSTER_MAX_AGE_MS / 1000:
            continue
        by_parent[r["parent_id"] or r["id"]].append(r)
    for group in by_parent.values():
        parents = [r for r in group if not r["placebo"]]
        if len(parents) != 1 or len(group) != cfg.PLACEBOS + 1 or len({r["id"] for r in group}) != len(group):
            continue
        row = parents[0]
        if any(r[k] != row[k] for k in ("coin", "open_ms", "side", "type", "scope") for r in group):
            continue
        for side in ("*", row["side"]):
            families[row["coin"], row["type"], row["scope"], side].extend(group)
    return [dict(coin=coin, type=kind, scope=scope, side=side,
                 real=summarize([r for r in group if not r["placebo"]]),
                 control=summarize([r for r in group if r["placebo"]]))
            for (coin, kind, scope, side), group in families.items()]
