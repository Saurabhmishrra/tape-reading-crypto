"""Offline BTC round-level study on exported Replay JSONL. Never sends orders or changes grades."""

import argparse
from collections import defaultdict
import gzip
import json
from math import isfinite
from statistics import mean

VENUE = "hyperliquid_perp"
SECONDS = (1, 5, 30)
# Fixed experimental assumptions, not an account fee schedule.
LATENCY_MS = 250
MAX_WAIT_MS = 500
FEE_BP = 5
SLIP_BP = 1
SIZE_BTC = 0.001


def lines(path):
    with (gzip.open if str(path).endswith(".gz") else open)(path, "rt", encoding="utf-8") as stream:
        for line in stream:
            yield json.loads(line)


def capture(events, cutoff):
    """Use receipt time for decisions. Keep native snapshots and explicit breaks in coverage."""
    quotes, trades, gaps = [], [], []
    first = last = None
    for event in events:
        at = event["at"]
        if at >= cutoff:
            break
        if last is not None and at < last:
            raise ValueError("Use one chronological Replay export per capture")
        first, last = at if first is None else first, at
        if event.get("venue") == VENUE and event["kind"] in ("boundary", "rejected"):
            if event.get("reason") != "duplicate" and event.get("precision") != "rounded":
                gaps.append(at)
        if event["kind"] == "trade" and event["trade"]["venue"] == VENUE:
            trade = event["trade"]
            if trade["coin"] != "BTC":
                raise ValueError("This study is frozen to BTC")
            trades.append((at, trade["t"], trade["px"]))
        if event["kind"] != "book":
            continue
        book = event["book"]
        if book["venue"] != VENUE or book.get("precision") != "native":
            continue
        if (book["coin"] != "BTC" or book["kind"] != "snapshot" or book.get("invalidDepth")
                or not book["bids"] or not book["asks"] or not 0 <= at - book["t"] <= MAX_WAIT_MS):
            gaps.append(at)
            continue
        bid, bq = max(book["bids"])
        ask, aq = min(book["asks"])
        if 0 < bid < ask and min(bq, aq) >= SIZE_BTC:
            quotes.append((at, bid, ask))
        else:
            gaps.append(at)
    return first, last, trades, quotes, gaps


def response(row, tape):
    first, last, prints, quotes, gaps = tape
    minute = row["reaction"]["touch_ms"]
    if minute is None or first is None or first > minute or last < minute:
        return None
    side = 1 if row["side"] == "support" else -1
    level = row["level"]
    touch = next(((at, px) for at, t, px in prints if minute <= t < minute + 60000
                  and side * (px-level) <= level * 0.0005 + 1e-12), None)
    if touch is None:
        return None
    start, anchor = touch
    end = start + 30000 + LATENCY_MS + MAX_WAIT_MS
    if last < end or any(minute <= t <= end for t in gaps):
        return None
    window = [(at, t, px) for at, t, px in prints if minute <= at <= end]
    if any(not 0 <= at-t <= MAX_WAIT_MS or not isfinite(px) or px <= 0 for at, t, px in window):
        return None
    if any(a[1] > b[1] for a, b in zip(window, window[1:])):
        return None
    nearby = [q for q in quotes if minute - 1000 <= q[0] <= end]
    times = [minute, *(q[0] for q in nearby), end]
    if any(b-a > 1000 for a, b in zip(times, times[1:])):
        return None
    # A decision can only use a fresh quote received after its latency has elapsed.
    def execution(delay, direction):
        target = start + delay + LATENCY_MS
        for at, bid, ask in nearby:
            if target <= at <= target + MAX_WAIT_MS:
                return (ask if direction > 0 else bid) * (1 + direction * SLIP_BP/10000)
        return None

    entry = execution(0, side)
    if entry is None:
        return None
    result = {}
    for seconds in SECONDS:
        exit_px = execution(seconds*1000, -side)
        if exit_px is None:
            return None
        moves = [0.] + [side * (px/anchor-1) * 10000 for at, _, px in window
                        if start < at <= start + seconds*1000]
        net = side * (exit_px/entry-1) * 10000 - FEE_BP * (1 + exit_px/entry)
        result[seconds] = (max(moves), -min(moves), net)
    return result


def study(rows, captures, cutoff):
    """Use only groups where all four levels touched and the same capture covers all four."""
    groups = defaultdict(list)
    for r in rows:
        if (r["close_ms"] < cutoff and r["status"] == "closed" and r["coin"] == "BTC"
                and r["type"] == "round" and r.get("reaction") and r["id"].startswith("v2:")):
            groups[r["parent_id"] or r["id"]].append(r)
    pairs = {}
    eligible = {k: g for k, g in groups.items() if len(g) == 4 and len({r["id"] for r in g}) == 4
                and sum(not r["placebo"] for r in g) == 1 and len({(r["open_ms"], r["side"]) for r in g}) == 1}
    for events in captures:
        tape = capture(events, cutoff)
        for key, group in eligible.items():
            if key in pairs:
                continue
            outcomes = [response(r, tape) for r in sorted(group, key=lambda r: r["placebo"])]
            if all(outcomes):
                pairs[key] = outcomes
    output = {"rule": "BTC-round-touch-v1", "before_ms": cutoff, "eligible": len(eligible),
              "matched": len(pairs), "skipped": len(eligible)-len(pairs), "seconds": {}}
    if pairs:
        for sec in SECONDS:
            summary = {}
            for i, metric in enumerate(("mfe_bp", "mae_bp", "net_bp")):
                real = mean(g[0][sec][i] for g in pairs.values())
                control = mean(mean(r[sec][i] for r in g[1:]) for g in pairs.values())
                summary[metric] = dict(real=round(real, 4), control=round(control, 4), gap=round(real-control, 4))
            output["seconds"][sec] = summary
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before-ms", type=int, required=True, help="Exclusive start of reserved evaluation data")
    parser.add_argument("--episodes", required=True, help="One grader episode day (.jsonl or .jsonl.gz)")
    parser.add_argument("captures", nargs="+", help="Replay export(s) from the same BTC period")
    args = parser.parse_args()
    print(json.dumps(study(lines(args.episodes), (lines(p) for p in args.captures), args.before_ms), indent=2))
