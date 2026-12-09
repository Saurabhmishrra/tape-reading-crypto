# Adapted from tape_reader/pivots.py and tape_reader/levels.py
"""Daily and weekly pivots, untouched equal highs/lows, and round levels."""

from datetime import datetime, timezone
from math import ceil, floor

from . import config as cfg
from .episodes import Candle


def fib_pivots(high, low, close):
    # Fibonacci pivots; CPR BC/TC are computed separately in levels_at.
    p = (high + low + close) / 3
    r = high - low
    return {"P": p, "R1": p + 0.382 * r, "R2": p + 0.618 * r, "R3": p + 1.000 * r,
            "S1": p - 0.382 * r, "S2": p - 0.618 * r, "S3": p - 1.000 * r}


def make_level(coin, kind, price, mid, name=None, scope=None, lo=None, hi=None, far=None, usd=None):
    lo = price if lo is None else lo
    hi = price if hi is None else hi
    key = name or (f"{price:g}" if lo == hi else f"{lo:g}-{hi:g}")
    return {
        "id": f"{coin}:{kind}:{scope or '-'}:{key}", "coin": coin, "type": kind, "scope": scope,
        "side": "support" if price < mid else "resistance", "price": price, "lo": lo, "hi": hi,
        "far": far, "usd": usd, "name": name, "source": "hyperliquid",
    }


def equal_levels(minutes, t_ms, price):
    cutoff = (t_ms - cfg.DAY_MS) // cfg.CHECKPOINT_MS * cfg.CHECKPOINT_MS
    bars = {}
    for t, _, high, low, _ in minutes:
        if cutoff <= t <= t_ms - cfg.MINUTE_MS:
            ts = t // cfg.CHECKPOINT_MS * cfg.CHECKPOINT_MS
            values = bars.setdefault(ts, [])
            values.append((high, low))

    by_time = {ts: (max(h for h, _ in values), min(l for _, l in values))
               for ts, values in bars.items()}
    ready = sorted(ts for ts, values in bars.items()
                   if len(values) == cfg.CHECKPOINT_MS // cfg.MINUTE_MS
                   and ts + cfg.CHECKPOINT_MS <= t_ms)
    for name, idx, sign in (("EQH", 0, 1), ("EQL", 1, -1)):
        swings = []
        for ts in ready:
            neighbours = [ts + i * cfg.CHECKPOINT_MS for i in range(-cfg.SWING_BARS, cfg.SWING_BARS + 1) if i]
            extreme = by_time[ts][idx]
            if all(n in by_time and len(bars[n]) == cfg.CHECKPOINT_MS // cfg.MINUTE_MS
                   and sign * (extreme - by_time[n][idx]) > 0 for n in neighbours):
                swings.append((extreme, ts))
        groups = []
        for extreme, ts in sorted(swings):
            if not groups or extreme - groups[-1][0][0] > groups[-1][0][0] * cfg.EQUAL_TOL:
                groups.append([])
            groups[-1].append((extreme, ts))
        targets = []
        for group in groups:
            if len(group) < 2:
                continue
            level = max(v for v, _ in group) if sign > 0 else min(v for v, _ in group)
            last = max(ts for _, ts in group)
            if not any(sign * (bar[idx] - level) > 0 for ts, bar in by_time.items() if ts > last):
                targets.append(level)
        if targets:
            yield name, min(targets, key=lambda value: abs(value - price))


def levels_at(coin: str, t_ms: int, daily: list[Candle], m1: list[Candle], price: float) -> list[dict]:
    levels = []
    day_start = t_ms // cfg.DAY_MS * cfg.DAY_MS
    completed = sorted(c for c in daily if c[0] < day_start)
    since_monday = datetime.fromtimestamp(day_start / 1000, timezone.utc).weekday()
    monday = day_start - since_monday * cfg.DAY_MS
    yesterday = next((c for c in reversed(completed) if c[0] == day_start - cfg.DAY_MS), None)
    if yesterday is not None:
        _, _, high, low, close = yesterday
        pivots = fib_pivots(high, low, close)
        pivots["BC"] = (high + low) / 2
        pivots["TC"] = 2 * pivots["P"] - pivots["BC"]
        levels.extend(make_level(coin, "pivot", px, price, f"daily {name}") for name, px in pivots.items())
        levels.extend(make_level(coin, "stop_pool", px, price, name) for name, px in (("PDH", high), ("PDL", low)))

    previous_week = [c for c in completed if monday - cfg.WEEK_DAYS * cfg.DAY_MS <= c[0] < monday]
    if len(previous_week) >= cfg.MIN_WEEK_DAYS:
        high, low, close = max(c[2] for c in previous_week), min(c[3] for c in previous_week), previous_week[-1][4]
        levels.extend(make_level(coin, "pivot", px, price, f"weekly {name}")
                      for name, px in fib_pivots(high, low, close).items())
        levels.extend(make_level(coin, "stop_pool", px, price, name) for name, px in (("PWH", high), ("PWL", low)))

    levels.extend(make_level(coin, "stop_pool", px, price, name) for name, px in equal_levels(m1, t_ms, price))
    step = cfg.ROUND_STEP[coin]
    lower = ceil(price * (1 - cfg.LEVEL_RANGE) / step)
    upper = floor(price * (1 + cfg.LEVEL_RANGE) / step)
    levels.extend(make_level(coin, "round", n * step, price) for n in range(lower, upper + 1))
    return levels
