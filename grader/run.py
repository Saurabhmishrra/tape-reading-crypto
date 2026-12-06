"""Build the latest market snapshot, grade finished candles, and write the data tree."""

import argparse
import asyncio
from collections import deque
import json
from math import isfinite
from pathlib import Path
import time

from . import config as cfg, store
from .contract import COINS, validate
from .discover import listen_trades
from .episodes import EpisodeBook
from .hlapi import DeadlineExceeded, InfoClient, stream_leaderboard
from .hlmap import build_clusters, classify_orders, coverage, parse_pnl, parse_positions
from .pivots import levels_at, make_level
from .registry import Registry
from .stats import scorecard

HOUR_MS = 60 * cfg.MINUTE_MS
PUBLISH_RESERVE_S = 120


def candle_rows(raw, end_ms, span):
    candles = {}
    for r in raw:
        t = int(r["t"])
        values = tuple(float(r[key]) for key in ("o", "h", "l", "c"))
        if t % span == 0 and t + span <= end_ms and all(isfinite(v) and v > 0 for v in values):
            if values[2] <= min(values[0], values[3]) <= max(values[0], values[3]) <= values[1]:
                candles[t] = (t, *values)
    return [candles[t] for t in sorted(candles)]


def price_context(result):
    metadata, contexts = result
    prices, open_interest = {}, {}
    for item, context in zip(metadata["universe"], contexts):
        coin = item["name"]
        if coin in COINS:
            price = float(context.get("midPx") or context["markPx"])
            oi = float(context["openInterest"]) * price
            if not (isfinite(price) and price > 0 and isfinite(oi) and oi >= 0):
                raise ValueError(f"invalid Hyperliquid context for {coin}")
            prices[coin], open_interest[coin] = price, oi
    if set(prices) != set(COINS):
        raise ValueError("Hyperliquid context is missing BTC or ETH")
    return prices, open_interest


def poll_wallets(client, registry, now_ms, deadline, clock, errors):
    stopped = False
    wallets_polled = orders_polled = 0
    elapsed_ms = lambda: now_ms + int((clock() - started) * 1000)
    started = clock()
    picks = registry.choose(now_ms)
    positions = deque(picks["positions"])
    orders = deque(picks["orders"])
    pnls = deque(picks["pnl"])

    def poll(kind, addr):
        nonlocal stopped, wallets_polled, orders_polled
        if clock() >= deadline:
            stopped = True
            return
        try:
            if kind == "positions":
                p = parse_positions(client.clearinghouse(addr))
                registry.record_positions(addr, p, elapsed_ms())
                wallets_polled += 1
            elif kind == "orders":
                order_list = client.open_orders(addr)
                p = registry.wallets[addr]["positions"]
                registry.record_orders(addr, classify_orders(order_list, p), elapsed_ms())
                orders_polled += 1
            else:
                pnl = parse_pnl(client.portfolio(addr))
                if pnl is not None:
                    registry.record_pnl(addr, pnl, elapsed_ms())
        except DeadlineExceeded:
            stopped = True
        except (OSError, ValueError, KeyError, TypeError) as exc:
            if len(errors) < 20:
                errors.append(f"{kind} request failed: {type(exc).__name__}")

    # Give the largest wallets current positions before matching their triggers.
    for _ in range(min(cfg.ORDER_PRIORITY, len(positions))):
        poll("positions", positions.popleft())
        if stopped:
            break
    while not stopped and (positions or orders or pnls):
        for _ in range(min(2 if orders else 8, len(positions))):
            poll("positions", positions.popleft())
            if stopped:
                break
        if orders and not stopped:
            poll("orders", orders.popleft())
        if pnls and not stopped:
            poll("pnl", pnls.popleft())
    return wallets_polled, orders_polled


def historical_snapshots(coin, first_ms, minutes, daily):
    result = []
    last_hour = None
    previous = None
    for t, _, _, _, close in minutes:
        hour = t // HOUR_MS * HOUR_MS
        if t >= first_ms and hour != last_hour and previous and previous[0] == t - cfg.MINUTE_MS:
            # Published at the hour. The first eligible candle opens strictly later.
            px = previous[1]
            result.append({"snapshot_ms": t, "levels": levels_at(coin, t, daily, minutes, px)})
            last_hour = hour
        previous = t, close
    return result


def missing_periods(candles, start, last):
    expected = start
    for t, *_ in candles:
        if t < start:
            continue
        if expected < t:
            yield {"from_ms": expected, "to_ms": t - cfg.MINUTE_MS}
        expected = t + cfg.MINUTE_MS
    if expected <= last:
        yield {"from_ms": expected, "to_ms": last}


def run(data_dir: Path, now_ms: int, max_seconds: int = 600, client=None,
        listen=listen_trades, backfill_days: int = 0, *, seed=stream_leaderboard, clock=time.monotonic):
    data_dir = Path(data_dir)
    with store.writer_lock(data_dir):
        return _run(data_dir, now_ms, max_seconds, client or InfoClient(clock=clock),
                    listen, max(0, backfill_days), seed, clock)


def _run(data_dir, now_ms, max_seconds, client, listen, backfill_days, seed, clock):
    started = clock()
    deadline = started + max_seconds
    poll_until = max(started, deadline - PUBLISH_RESERVE_S)
    if isinstance(client, InfoClient):
        client.deadline = deadline

    previous = store.load(data_dir)
    registry = Registry(previous["registry"])
    book = EpisodeBook(previous["episodes"])
    watermarks = dict(previous["watermark"].get("coins", {}))
    errors = []
    prices, oi = price_context(client.meta_ctxs())

    for_refresh = registry.seed_ms is None or now_ms - registry.seed_ms >= cfg.DAY_MS
    if for_refresh and clock() + 20 < poll_until:
        try:
            rows = seed()
            for addr, value, pnl in rows:
                registry.add(addr, now_ms, value, pnl)
            if rows:
                registry.seed_ms = now_ms
            else:
                errors.append("leaderboard returned no eligible wallets")
        except (OSError, ValueError) as exc:
            errors.append(f"leaderboard unavailable: {type(exc).__name__}")

    wait = min(cfg.DISCOVERY_SECONDS, max(0, int(poll_until - clock() - 15)))
    if wait >= 5:
        try:
            for addr in asyncio.run(listen(seconds=wait)):
                registry.add(addr, now_ms)
        except (OSError, RuntimeError, ValueError) as exc:
            errors.append(f"trade discovery unavailable: {type(exc).__name__}")

    try:
        if isinstance(client, InfoClient):
            client.deadline = poll_until
        wallets_polled, orders_polled = poll_wallets(client, registry, now_ms, poll_until, clock, errors)
    finally:
        if isinstance(client, InfoClient):
            client.deadline = deadline

    snapshot_ms = now_ms + int((clock() - started) * 1000)
    registry.expire(snapshot_ms)
    wallets = registry.wallets_for_map(snapshot_ms)
    clusters = build_clusters(wallets, prices)
    shares = coverage(wallets, prices, oi)
    latest = {"version": 1, "generated_ms": snapshot_ms, "snapshot_ms": snapshot_ms, "coins": {}}
    snapshots = dict(previous["snapshots"].get("coins", {}))
    gaps = list(previous["watermark"].get("gaps", []))
    closed = []
    candles_processed = 0
    last_done = now_ms // cfg.MINUTE_MS * cfg.MINUTE_MS - cfg.MINUTE_MS

    for coin in COINS:
        ready = watermarks.get(coin)
        if ready is None:
            ready = last_done - max(1, backfill_days * cfg.DAY_MS // cfg.MINUTE_MS) * cfg.MINUTE_MS
        first = ready + cfg.MINUTE_MS
        start = max(last_done - (cfg.CANDLE_LIMIT - 1) * cfg.MINUTE_MS,
                    min(first - cfg.DAY_MS, last_done - cfg.DAY_MS))
        daily = candle_rows(client.candles(coin, "1d", now_ms - 16 * cfg.DAY_MS, now_ms), now_ms, cfg.DAY_MS)
        minute = candle_rows(client.candles(coin, "1m", start, now_ms), now_ms, cfg.MINUTE_MS)
        levels = levels_at(coin, snapshot_ms, daily, minute, prices[coin])
        for (kind, scope), rows in clusters[coin].items():
            for row in rows:
                levels.append(make_level(coin, kind, row["edge"], prices[coin], scope=scope,
                                         lo=row["lo"], hi=row["hi"], far=row["far"], usd=row["usd"]))
        latest["coins"][coin] = {"price": prices[coin], "coverage": shares[coin], "levels": levels}
        history = snapshots.get(coin, [])
        if backfill_days and coin not in watermarks:
            history = historical_snapshots(coin, first, minute, daily)
        if not history or snapshot_ms > history[-1]["snapshot_ms"]:
            history.append({"snapshot_ms": snapshot_ms, "levels": levels})
        process = [c for c in minute if c[0] >= first]
        gaps.extend(missing_periods(process, first, last_done))
        # Seed side from the previous closed minute when starting without a book.
        prior = next((c for c in reversed(minute) if c[0] < first), None)
        if coin not in book.last_close and prior:
            book.last_t[coin], book.last_close[coin] = prior[0], prior[4]
        closed.extend(book.process(coin, process, history))
        candles_processed += len(process)
        if process:
            watermarks[coin] = process[-1][0]
        min_snapshot = watermarks.get(coin, first) - cfg.SNAPSHOT_HISTORY_MS
        snapshots[coin] = [s for s in history if s["snapshot_ms"] >= min_snapshot] or history[-1:]

    cutoff = now_ms - cfg.WINDOW_DAYS * cfg.DAY_MS
    rows_by_id = {r["id"]: r for r in previous["rows"] if r["close_ms"] >= cutoff}
    for row in closed:
        if issues := validate("episode_row", row):
            errors.extend(f"episode row: {msg}" for msg in issues)
        else:
            rows_by_id[row["id"]] = row
    rows = list(rows_by_id.values())
    outputs = {}
    for key, payload in (("levels_latest", latest), ("scorecard", scorecard(rows, now_ms, cfg.WINDOW_DAYS))):
        if issues := validate(key, payload):
            errors.extend(f"{key}: {msg}" for msg in issues)
        else:
            outputs[key] = payload
    recent_gaps = [dict(from_ms=a, to_ms=b) for a, b in sorted({
        (g["from_ms"], g["to_ms"]) for g in gaps if g["to_ms"] >= cutoff
    })]
    meta = {
        "version": 1, "run_started_ms": now_ms, "run_ended_ms": now_ms + int((clock() - started) * 1000),
        "watermark_ms": min(watermarks.get(c, 0) for c in COINS),
        "wallets_known": len(registry.wallets), "wallets_polled": wallets_polled, "orders_polled": orders_polled,
        "weight_used": client.weight_used, "coverage": {c: shares[c]["share"] for c in COINS},
        "candles_processed": candles_processed, "episodes_open": len(book.open_real()),
        "episodes_closed": sum(not e["placebo"] and e["status"] == "closed" for e in closed),
        "gaps": recent_gaps, "errors": errors,
    }
    if issues := validate("meta", meta):
        raise ValueError(f"invalid metadata: {issues}")
    outputs["meta"] = meta
    state = {"registry": registry.to_state(), "episodes": book.to_state(),
             "snapshots": {"coins": snapshots}, "watermark": {"coins": watermarks, "gaps": recent_gaps}, "rows": rows}
    store.save(data_dir, state, outputs)
    return meta


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path("data"))
    parser.add_argument("--max-seconds", type=int, default=600)
    parser.add_argument("--backfill-days", type=int, default=0)
    args = parser.parse_args()
    result = run(args.data_dir, int(time.time() * 1000), args.max_seconds, backfill_days=args.backfill_days)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
