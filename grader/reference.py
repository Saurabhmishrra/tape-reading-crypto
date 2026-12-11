# Adapted from tape_reader/digest.py
"""Reference scorecard from a copy of tape_reader's episodes database (read-only).

    python -m grader.reference --db reference/tape_reader_alerts_20261206.db --out web/public/reference.json --rates

Mapping: level_type -> type (whale_vwap and any type not in our list are dropped); `subtype` is the scope for
stop_cluster / forced_flow / tp_cluster (everyone | pnl), null otherwise; wall venues are pooled. Bucket is
recomputed with bucket_label(type, coin, size_usd) for real episodes; placebos copy their parent's bucket (their
size is not stored); a missing size falls back to tape_reader's own label mapped to ours, else "all".
"""
import argparse
import json
import re
import sqlite3
from collections import Counter
from pathlib import Path

from grader.contract import COINS, LEVEL_TYPES, bucket_label
from grader.stats import BUCKETED, DAY_MS, scorecard

SPLIT_TYPES = ("stop_cluster", "forced_flow", "tp_cluster")
WEEK_MS = 7 * 24 * 3600 * 1000
COLS = ("id", "ts_open", "coin", "placebo", "parent_id", "level_type", "subtype", "side", "level_px", "open_px",
        "size_usd", "size_bucket", "status", "touched", "label", "t_label_s", "mfe15", "mae15", "mfe60", "mae60",
        "swept", "t_swept_s", "rev15", "rev60", "name")


def map_bucket(label):
    """tape_reader label ('<$8M', '$8-16M', '≥$16M') -> ours ('<8M', '8-16M', '16M+'), else 'all'."""
    m = re.fullmatch(r"(<|≥)?\$?([\d.]+)(?:-([\d.]+))?M", label or "")
    if not m:
        return "all"
    pre, a, b = m.groups()
    return "<%sM" % a if pre == "<" else "%sM+" % a if pre == "≥" else "%s-%sM" % (a, b)


def load(db_path):
    con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    try:
        have = {r[1] for r in con.execute("PRAGMA table_info(episodes)")}
        cols = [c for c in COLS if c in have]
        cur = con.execute("SELECT %s FROM episodes WHERE status = 'closed' ORDER BY ts_open" % ", ".join(cols))
        return [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        con.close()


def wrong_side_cluster(r):
    """tape_reader set a cluster's far edge from the cluster's side (long clusters below price), not from where
    price was, so a cluster already under/over price was 'swept' on its first print. The live grader skips these
    (episodes._open); a long cluster is support, a short one resistance."""
    if r["level_type"] not in ("stop_cluster", "forced_flow") or r["placebo"]:
        return False
    m = re.match(r"\s*\w+\s+(long|short)\s", r.get("name") or "")
    return bool(m) and r["side"] == ("resistance" if m.group(1) == "long" else "support")


def to_rows(raw):
    """tape_reader rows -> episode rows. Returns (rows, dropped Counter, bucket-source Counter)."""
    dropped, src = Counter(), Counter()
    real_bucket = {}
    out = []
    bad = {r["id"] for r in raw if wrong_side_cluster(r)}
    for r in sorted(raw, key=lambda r: r["placebo"]):  # reals first so placebos can copy the parent bucket
        typ = r["level_type"]
        if r["id"] in bad:
            dropped["wrong-side cluster"] += 1
            continue
        if r["placebo"] and r["parent_id"] in bad:
            dropped["wrong-side cluster placebo"] += 1
            continue
        if typ not in LEVEL_TYPES or r["coin"] not in COINS:
            dropped[typ if typ not in LEVEL_TYPES else "coin:%s" % r["coin"]] += 1
            continue
        if typ not in BUCKETED:
            bucket = "all"
        elif r["placebo"] and r["parent_id"] in real_bucket:
            bucket = real_bucket[r["parent_id"]]; src["parent"] += 1
        elif r.get("size_usd") is not None:
            bucket = bucket_label(typ, r["coin"], r["size_usd"]); src["size_usd"] += 1
        elif r.get("size_bucket"):
            bucket = map_bucket(r["size_bucket"]); src["tape_reader label"] += 1
        else:
            bucket = "all"; src["all"] += 1
        if not r["placebo"]:
            real_bucket[r["id"]] = bucket
        t = r["ts_open"]
        sw = t + int(r["t_swept_s"] * 1000) if r.get("swept") and r.get("t_swept_s") is not None else None
        out.append({
            "id": str(r["id"]), "parent_id": None if r["parent_id"] is None else str(r["parent_id"]),
            "placebo": bool(r["placebo"]), "coin": r["coin"], "type": typ,
            "scope": r["subtype"] if typ in SPLIT_TYPES else None, "side": r["side"], "bucket": bucket,
            "level": r["level_px"], "far": None, "ref_px": r["open_px"], "open_ms": t,
            "close_ms": t + int((r.get("t_label_s") or 3600) * 1000), "label": r["label"],
            "touched": bool(r["touched"]), "swept_ms": sw, "rev15_bps": r.get("rev15"), "rev60_bps": r.get("rev60"),
            "mfe15_bps": r.get("mfe15"), "mae15_bps": r.get("mae15"), "mfe60_bps": r.get("mfe60"),
            "mae60_bps": r.get("mae60"), "snapshot_age_s": None, "status": "closed"})
    return out, dropped, src


def data_window(rows, now_ms):
    """The span the reference rows really cover. The scorecard's own window is its 365-day lookback, which is
    longer than the data, so the page would claim a year it does not have."""
    first = min(r["open_ms"] for r in rows)
    return {"from_ms": first, "to_ms": now_ms, "days": round((now_ms - first) / DAY_MS, 1)}


def rates_table(rows):
    """Markdown: real episodes per week per (coin, type, scope) over the span of the data."""
    reals = [r for r in rows if not r["placebo"]]
    span = max(r["open_ms"] for r in reals) - min(r["open_ms"] for r in reals)
    weeks = span / WEEK_MS
    cnt = Counter((r["coin"], r["type"], r["scope"] or "—") for r in reals)
    lines = ["Span %.1f days (%d real episodes).\n" % (weeks * 7, len(reals)),
             "| coin | type | scope | real episodes | per week |", "|---|---|---|---:|---:|"]
    for (c, t, s), n in sorted(cnt.items()):
        lines.append("| %s | %s | %s | %d | %.1f |" % (c, t, s, n, n / weeks))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--rates", action="store_true")
    a = ap.parse_args(argv)
    rows, dropped, src = to_rows(load(a.db))
    now = max(r["open_ms"] for r in rows)
    sc = scorecard(rows, now, window_days=365, source="tape_reader")
    sc["window"] = data_window(rows, now)
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(sc, separators=(",", ":")) + "\n")
    print("dropped:", dict(dropped), "| bucket from:", dict(src), "| rows:", len(sc["rows"]))
    if a.rates:
        print(rates_table(rows))


if __name__ == "__main__":
    main()
