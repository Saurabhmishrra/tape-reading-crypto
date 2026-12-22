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
from .episodes import EpisodeBook, current_rows
from .behaviour import behaviour
from .hlapi import DeadlineExceeded, InfoClient, stream_leaderboard
from .hlmap import build_clusters, build_map, classify_orders, coverage, parse_pnl, parse_positions
from .pivots import levels_at, make_level
from .registry import Registry
from .stats import scorecard

HOUR_MS = 60 * cfg.MINUTE_MS
PUBLISH_RESERVE_S = 120
API_ERRORS = (OSError, ValueError, KeyError, TypeError, DeadlineExceeded)


def candle_rows(raw, end_ms, span):
    candles = {}
    for r in raw:
        t = int(r["t"])
        values = tuple(float(r[key]) for key in ("o", "h", "l", "c"))
        if t % span == 0 and t + span <= end_ms and all(isfinite(v) and v > 0 for v in values):
            if values[2] <= min(values[0], values[3]) <= max(values[0], values[3]) <= values[1]:
                candles[t] = (t, *values)
    return [candles[t] for t in sorted(candles)]


def closed_candles(client, coin, interval, start, end):
    """Reuse only complete closed prefixes on the persistent live client."""
    span = cfg.DAY_MS if interval == "1d" else cfg.MINUTE_MS
    cache = getattr(client, "closed_cache", None)
    if cache is None:
        return candle_rows(client.candles(coin, interval, start, end), end, span)
    key = coin, interval
    first, stop = start // span * span, end // span * span
    refreshed, previous = cache.get(key, (0, []))
    prefix = []
    # Re-read recent corrections every tick and the full window at least hourly.
    if previous and 0 <= end - refreshed < HOUR_MS and previous[0][0] <= first:
        if interval == "1d" and previous[-1][0] == stop - span and previous[0][0] == first:
            return previous
        if interval == "1m" and 0 < stop - previous[-1][0] <= 10 * span:
            prefix = [row for row in previous if first <= row[0] < stop - 10 * span]
    since = prefix[-1][0] + span if prefix else start
    rows = prefix + candle_rows(client.candles(coin, interval, since, end), end, span)
    if (len(rows) == (stop - first) // span and rows and rows[0][0] == first and rows[-1][0] == stop - span):
        cache[key] = (refreshed if prefix else end, rows)
    else:
        cache.pop(key, None)
    return rows


def price_context(result):
    metadata, contexts = result
    prices, open_interest = {}, {}
    for item, context in zip(metadata["universe"], contexts):
        coin = item["name"]
        if coin in COINS:
            price = float(context.get("midPx") or context["markPx"])
            oi = float(context["openInterest"]) / 2 * price  # Hyperliquid counts longs plus shorts
            if not (isfinite(price) and price > 0 and isfinite(oi) and oi >= 0):
                raise ValueError(f"invalid Hyperliquid context for {coin}")
            prices[coin], open_interest[coin] = price, oi
    if set(prices) != set(COINS):
        raise ValueError("Hyperliquid context is missing BTC or ETH")
    return prices, open_interest


def poll_wallets(client, registry, now_ms, deadline, clock, errors, weight_budget=None, *, live=False):
    """Poll positions, trigger orders and PnL until the deadline. Orders may use at most ORDER_BUDGET_SHARE of
    `weight_budget` (default: the polling window at the per-minute limit), wallets with positions of at least
    ORDER_LARGE_USD first and largest first; smaller wallets only get what that cap leaves. Positions get the rest."""
    stopped = False
    wallets_polled = orders_polled = order_attempts = 0
    elapsed_ms = lambda: now_ms + int((clock() - started) * 1000)
    started = clock()
    if weight_budget is None:
        weight_budget = max(0.0, deadline - started) / 60 * cfg.WEIGHT_PER_MINUTE
    order_cap = int(cfg.ORDER_BUDGET_SHARE * weight_budget // cfg.ORDER_WEIGHT)
    picks = registry.choose(now_ms)
    positions = deque(picks["positions"])
    orders = deque(picks["orders"])
    pnls = deque(picks["pnl"])

    def poll(kind, addr):
        nonlocal stopped, wallets_polled, orders_polled, order_attempts
        if clock() >= deadline:
            stopped = True
            return
        try:
            if kind == "positions":
                p = parse_positions(client.clearinghouse(addr))
                registry.record_positions(addr, p, elapsed_ms())
                wallets_polled += 1
            elif kind == "orders":
                order_attempts += 1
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

    if live:
        # Spread short cycles across the ranked wallets, and leave time for trigger orders.
        for queue, key in ((positions, "position_ms"), (orders, "order_ms")):
            eligible = [a for a in queue if now_ms - (registry.wallets[a][key] or 0) >= 15 * cfg.MINUTE_MS]
            queue.clear()
            queue.extend(eligible)

    # Give the largest wallets current positions before matching their triggers.
    for _ in range(min(2 if live else cfg.ORDER_PRIORITY, len(positions))):
        poll("positions", positions.popleft())
        if stopped:
            break
    def notional(addr):
        wallet = registry.wallets[addr]
        return sum(p[3] for p in wallet["positions"].values())

    large = sorted((a for a in orders if notional(a) >= cfg.ORDER_LARGE_USD), key=lambda a: (-notional(a), a))
    orders = deque(large + [a for a in orders if notional(a) < cfg.ORDER_LARGE_USD])
    while not stopped and (positions or orders or pnls):
        for _ in range(min(2 if orders else 8, len(positions))):
            poll("positions", positions.popleft())
            if stopped:
                break
        if orders and not stopped:
            if order_attempts >= order_cap:
                orders.clear()
            else:
                if (order_attempts + 1) % cfg.ORDER_ROTATE_EVERY == 0:
                    # Reserve the same fraction in the scheduled fallback as in the live tracker.
                    holders = (a for a in orders if registry.wallets[a]["positions"])
                    addr = min(holders, key=lambda a: registry.wallets[a]["order_ms"] or -1, default=orders[0])
                    orders.remove(addr)
                else:
                    addr = orders.popleft()
                poll("orders", addr)
        if pnls and not stopped:
            poll("pnl", pnls.popleft())
    return wallets_polled, orders_polled


def apply_observations(tracker, registry):
    """Move what the live tracker polled into the registry. Returns (positions applied, orders applied)."""
    applied = {"positions": 0, "orders": 0}
    for obs in tracker.drain():
        addr = obs["addr"]
        if addr not in registry.wallets:
            registry.add(addr, obs["ms"], src="stream")
        if obs["kind"] == "positions":
            registry.record_positions(addr, obs["positions"], obs["ms"])
        else:
            registry.record_orders(addr, obs["triggers"], obs["ms"])
        applied[obs["kind"]] += 1
    return applied["positions"], applied["orders"]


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
        listen=listen_trades, backfill_days: int = 0, *, seed=stream_leaderboard, clock=time.monotonic, fast=False, live=False,
        tracker=None, stream=None):
    data_dir = Path(data_dir)
    with store.writer_lock(data_dir):
        return _run(data_dir, now_ms, max_seconds, client or InfoClient(clock=clock),
                    listen, max(0, backfill_days), seed, clock, fast or live, live, tracker, stream)


def _run(data_dir, now_ms, max_seconds, client, listen, backfill_days, seed, clock, fast, live, tracker=None, stream=None):
    tracked = live and tracker is not None  # the live tracker and trade stream replace the listen and poll steps
    started = clock()
    deadline = started + max_seconds
    reserve_s = 30 if live else (60 if fast else PUBLISH_RESERVE_S)
    poll_until = max(started, deadline - reserve_s)
    if isinstance(client, InfoClient):
        client.deadline = deadline

    previous = store.load(data_dir)
    registry = Registry(previous["registry"])
    book = EpisodeBook(previous["episodes"])
    watermarks = dict(previous["watermark"].get("coins", {}))
    errors = []

    def abort(message):
        """A failed API call must not publish partial data: write meta (with the error) only."""
        errors.append(message)
        meta = {
            "version": 1, "run_started_ms": now_ms, "run_ended_ms": now_ms + int((clock() - started) * 1000),
            "watermark_ms": min(watermarks.get(c, 0) for c in COINS),
            "wallets_known": len(registry.wallets), "wallets_polled": 0, "orders_polled": 0,
            "weight_used": client.weight_used, "coverage": {c: 0.0 for c in COINS},
            "candles_processed": 0, "episodes_open": len(book.open_real()), "episodes_closed": 0,
            "gaps": list(previous["watermark"].get("gaps", [])), "errors": errors,
        }
        if issues := validate("meta", meta):
            raise ValueError(f"invalid metadata: {issues}")
        store.save_meta(data_dir, meta)
        return meta

    try:
        prices, oi = price_context(client.meta_ctxs())
    except API_ERRORS as exc:
        return abort(f"hyperliquid meta unavailable: {type(exc).__name__}: {exc}")

    for_refresh = registry.seed_ms is None or now_ms - registry.seed_ms >= cfg.DAY_MS
    if for_refresh and clock() + 20 < poll_until:
        try:
            rows = seed()
            if rows:
                for addr, value, pnl in rows:
                    registry.add(addr, now_ms, value, pnl)
                registry.seed_ms = now_ms
            elif rows is not None:
                errors.append("leaderboard returned no eligible wallets")
        except (OSError, ValueError) as exc:
            errors.append(f"leaderboard unavailable: {type(exc).__name__}")

    wait = min(20 if fast else cfg.DISCOVERY_SECONDS, max(0, int(poll_until - clock() - 15)))
    if tracked:
        wait = 0
    elif live:
        wait = min(wait, 5) if now_ms // cfg.MINUTE_MS % 5 == 0 else 0
    if wait >= 5:
        heard = set()
        try:
            heard.update(asyncio.run(listen(seconds=wait, found=heard)) or ())
        except Exception as exc:  # a dropped feed must never crash the run or skip publishing
            errors.append(f"discover: {type(exc).__name__}: {exc}"[:200])
        for addr in heard:
            registry.add(addr, now_ms)

    if tracked:
        for addr, trade_ms in (stream.drain() if stream is not None else {}).items():
            registry.add(addr, trade_ms, src="stream")
        wallets_polled, orders_polled = apply_observations(tracker, registry)
    else:
        request_limit = getattr(client, "limit", cfg.WEIGHT_PER_MINUTE)
        try:
            if isinstance(client, InfoClient):
                client.deadline = poll_until
                if live:
                    # Two daily and two minute requests can cost 250 weight on a long catch-up.
                    client.limit = max(cfg.ORDER_WEIGHT, request_limit - 250)
            budget = max(0.0, poll_until - clock()) / 60 * getattr(client, "limit", cfg.WEIGHT_PER_MINUTE)
            wallets_polled, orders_polled = poll_wallets(client, registry, now_ms, poll_until, clock, errors, budget, live=live)
        finally:
            if isinstance(client, InfoClient):
                client.limit = request_limit
                client.deadline = deadline

    snapshot_ms = now_ms + int((clock() - started) * 1000)
    registry.expire(snapshot_ms)
    if tracked:
        tracker.sync(registry, prices, snapshot_ms)
    wallets = registry.wallets_for_map(snapshot_ms)
    clusters = build_clusters(wallets, prices)
    liq_maps = build_map(wallets, prices)
    shares = coverage(wallets, prices, oi)
    latest = {"version": 1, "generated_ms": snapshot_ms, "snapshot_ms": snapshot_ms, "coins": {}}
    snapshots = dict(previous["snapshots"].get("coins", {}))
    gaps = list(previous["watermark"].get("gaps", []))
    closed = []
    candles_processed = 0
    # The fast cycle grades candles that close while wallet polling is running.
    candle_end = snapshot_ms if fast else now_ms
    last_done = candle_end // cfg.MINUTE_MS * cfg.MINUTE_MS - cfg.MINUTE_MS

    fetched = {}
    try:
        for coin in COINS:
            ready = watermarks.get(coin)
            if ready is None:
                ready = last_done - max(1, backfill_days * cfg.DAY_MS // cfg.MINUTE_MS) * cfg.MINUTE_MS
            first = ready + cfg.MINUTE_MS
            start = max(last_done - (cfg.CANDLE_LIMIT - 1) * cfg.MINUTE_MS,
                        min(first - cfg.DAY_MS, last_done - cfg.DAY_MS))
            daily = closed_candles(client, coin, "1d", candle_end - 16 * cfg.DAY_MS, candle_end)
            minute = closed_candles(client, coin, "1m", start, candle_end)
            fetched[coin] = first, daily, minute
    except API_ERRORS as exc:
        return abort(f"hyperliquid candles unavailable: {type(exc).__name__}: {exc}")

    for coin in COINS:
        first, daily, minute = fetched[coin]
        levels = levels_at(coin, snapshot_ms, daily, minute, prices[coin])
        for (kind, scope), rows in clusters[coin].items():
            for row in rows:
                levels.append(make_level(coin, kind, row["edge"], prices[coin], scope=scope,
                                         lo=row["lo"], hi=row["hi"], far=row["far"], usd=row["usd"]))
        latest["coins"][coin] = {"price": prices[coin], "coverage": shares[coin], "levels": levels,
                                 "map": liq_maps[coin]}
        history = snapshots.get(coin, [])
        # Old snapshots could contain unmatched entry triggers or expired positions.
        if previous["snapshots"].get("cluster_rules") != 2:
            for snap in history:
                snap["levels"] = [lv for lv in snap["levels"] if lv["type"] not in cfg.CLUSTER_TYPES]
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
        paths = stream.paths(coin, first, candle_end) if tracked and hasattr(stream, "paths") else None
        closed.extend(book.process(coin, process, history, paths))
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
    eligible = current_rows(rows)
    grades = scorecard(eligible, candle_end, cfg.WINDOW_DAYS)
    grades["generated_ms"] = now_ms
    for key, payload in (("levels_latest", latest), ("scorecard", grades)):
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
    if "levels_latest" in outputs and "scorecard" in outputs:
        outputs["bundle"] = {"version": 1, "run_ms": now_ms, "meta": meta,
                             "levels": outputs["levels_latest"], "scorecard": outputs["scorecard"],
                             "behaviour": behaviour(eligible, candle_end),
                             "order_coverage": registry.order_coverage(snapshot_ms, COINS)}
    state = {"registry": registry.to_state(), "episodes": book.to_state(),
             "snapshots": {"coins": snapshots, "cluster_rules": 2}, "watermark": {"coins": watermarks, "gaps": recent_gaps}, "rows": rows}
    store.save(data_dir, state, outputs)
    return meta


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path("data"))
    parser.add_argument("--max-seconds", type=int, default=600)
    parser.add_argument("--backfill-days", type=int, default=0)
    parser.add_argument("--fast", action="store_true", help="Use a shorter discovery and publish budget for frequent runs")
    args = parser.parse_args()
    started_ms = int(time.time() * 1000)
    result = run(args.data_dir, started_ms, args.max_seconds, backfill_days=args.backfill_days, fast=args.fast)
    print(json.dumps(result, indent=2))
    bundle = store._read_json(args.data_dir / "bundle.json", {})
    if bundle.get("run_ms") != started_ms:
        raise SystemExit("The run did not produce a complete publication.")


if __name__ == "__main__":
    main()
