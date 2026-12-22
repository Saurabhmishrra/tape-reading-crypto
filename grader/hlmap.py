# Adapted from tape_reader/hlmap.py and tape_reader/hlflow.py
"""Hyperliquid position and trigger aggregation from public response data."""

from collections import defaultdict
from math import ceil, floor, isfinite

from . import config as cfg
from .contract import COINS


def number(value):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if isfinite(n) else None


def parse_positions(ch: dict):
    result = {}
    for asset in ch["assetPositions"]:
        p = asset["position"]
        coin = p.get("coin")
        if coin not in COINS:
            continue
        size, entry, liq, value = map(number, (p.get("szi"), p.get("entryPx"),
                                              p.get("liquidationPx"), p.get("positionValue")))
        if size and entry and value is not None:
            result[coin] = (size, entry, liq if liq and liq > 0 else None, abs(value))
    return result


def classify_orders(orders: list[dict], positions: dict):
    result = []
    for order in orders:
        coin = order.get("coin")
        if coin not in COINS or not order.get("isTrigger") or order.get("children"):
            continue
        # A directional trigger alone could open or reverse a position.
        if order.get("reduceOnly") is not True and order.get("isPositionTpsl") is not True:
            continue
        label = order.get("orderType", "")
        kind = "stop" if label.startswith("Stop") else "tp" if label.startswith("Take Profit") else None
        side = {"A": "long", "B": "short"}.get(order.get("side"))
        px, size = number(order.get("triggerPx")), number(order.get("sz"))
        if kind is None or side is None or px is None or px <= 0 or size is None or size < 0:
            continue
        pos = positions.get(coin)
        if not pos or not pos[0] or (pos[0] > 0) != (side == "long"):
            continue
        size = abs(pos[0]) if size == 0 and order.get("isPositionTpsl") is True else min(size, abs(pos[0]))
        if size > 0:
            result.append({"coin": coin, "kind": kind, "side": side, "px": px, "sz": size,
                           "usd": px * size})
    return result


def parse_pnl(portfolio):
    for period, values in portfolio:
        if period == "perpAllTime" and values.get("pnlHistory"):
            return number(values["pnlHistory"][-1][1])
    return None


def new_exposure(before, after):
    return any(c not in before or pos[0] * before[c][0] <= 0 for c, pos in after.items())


def matching_exit(order, positions):
    pos = positions.get(order["coin"])
    return bool(not order.get("unmatched") and pos and pos[0] and (pos[0] > 0) == (order["side"] == "long"))


def _exits(wallet, coin, price):
    """Recheck the position at publication, including a partial close since the order poll."""
    positions = wallet.get("positions") or {}
    for order in wallet.get("triggers") or ():
        if order["coin"] != coin or not matching_exit(order, positions):
            continue
        kind, side, px = order["kind"], order["side"], order["px"]
        below = (side == "long") == (kind == "stop")
        if (below and px < price) or (not below and px > price):
            yield kind, side, px, min(order["usd"], abs(positions[coin][0]) * px)


def _entries(wallets, coin, price):
    for wallet in wallets.values():
        pnl = (wallet["pnl"] or 0) > 0
        position = wallet["positions"].get(coin)
        if position and position[2]:
            size, _, px, _ = position
            side = "long" if size > 0 else "short"
            if (size > 0 and px < price) or (size < 0 and px > price):
                yield "liq", side, px, abs(size) * price, pnl
        for kind, side, px, usd in _exits(wallet, coin, price):
            yield kind, side, px, usd, pnl


def _clusters(bins, coin, kind, side, mid):
    size = cfg.CLUSTER_BIN[coin]
    indices = sorted(bins)
    start = prev = None
    total = 0
    for idx in [*indices, None]:
        if prev is not None and (idx is None or idx - prev > 1 + cfg.CLUSTER_EMPTY_BINS):
            if total >= cfg.CLUSTER_MIN_USD[kind][coin]:
                below = (side == "long") == (kind != "tp_cluster")
                lo, hi = start * size, (prev + 1) * size
                # A bin can straddle mid. Cap its near edge at the closest price on its own side.
                if below and hi >= mid:
                    hi = max(lo, mid * (1 - 1e-12))
                elif not below and lo < mid:
                    lo = mid
                edge, far = (hi, lo) if below else (lo, hi)
                yield {"side": side, "lo": lo, "hi": hi, "edge": edge,
                       "far": far if kind in cfg.SWEEP_TYPES else None, "usd": total}
            start, total = None, 0
        if idx is not None:
            start = idx if start is None else start
            prev = idx
            total += bins[idx]


def build_clusters(wallets: dict, prices: dict[str, float]):
    result = {}
    categories = {"liq": ("liq_cluster", "forced_flow"), "stop": ("stop_cluster", "forced_flow"),
                  "tp": ("tp_cluster",)}
    for coin, price in prices.items():
        books = defaultdict(lambda: defaultdict(float))
        for category, side, px, usd, pnl in _entries(wallets, coin, price):
            if abs(px - price) > price * cfg.LEVEL_RANGE:
                continue
            idx = int(px // cfg.CLUSTER_BIN[coin])
            for kind in categories[category]:
                scopes = (None,) if kind == "liq_cluster" else ("everyone", "pnl") if pnl else ("everyone",)
                for scope in scopes:
                    books[kind, scope, side][idx] += usd
        by_type = defaultdict(list)
        for (kind, scope, side), bins in sorted(books.items()):
            by_type[kind, scope].extend(_clusters(bins, coin, kind, side, price))
        result[coin] = dict(by_type)
    return result


def coverage(wallets, prices, oi_usd):
    out = {}
    for coin, price in prices.items():
        # oi_usd is one-sided (see run.price_context), so a matched long and short count once.
        by_side = [0.0, 0.0]
        for wallet in wallets.values():
            position = wallet["positions"].get(coin)
            if position:
                by_side[position[0] < 0] += abs(position[0]) * price
        mapped = sum(by_side) / 2
        oi = oi_usd.get(coin, 0.0)
        out[coin] = {"map_usd": mapped, "oi_usd": oi, "share": mapped / oi if oi else 0.0}
    return out


MAP_KEYS = ("long_liq", "short_liq", "long_stop", "short_stop", "long_tp", "short_tp",
            "long_entry", "short_entry")


def build_map(wallets: dict, prices: dict[str, float]):
    """Per-coin liquidation / trigger / entry ladder plus position skew (see contract README)."""
    result = {}
    for coin, price in prices.items():
        size = cfg.CLUSTER_BIN[coin]
        first = floor(price * (1 - cfg.MAP_RANGE) / size)
        n = ceil(price * (1 + cfg.MAP_RANGE) / size) - first
        arrays = {key: [0.0] * n for key in MAP_KEYS}
        skew = {"long_usd": 0.0, "short_usd": 0.0, "long_upnl_usd": 0.0, "short_upnl_usd": 0.0,
                "long_in_profit_usd": 0.0, "short_in_profit_usd": 0.0, "long_wallets": 0, "short_wallets": 0}

        def add(key, px, usd):
            i = int(px // size) - first
            if 0 <= i < n:
                arrays[key][i] += usd

        for wallet in wallets.values():
            position = (wallet.get("positions") or {}).get(coin)
            if position:
                qty, entry, liq, _ = position
                side = "long" if qty > 0 else "short"
                usd = abs(qty) * price
                upnl = (price - entry) * qty
                skew[side + "_usd"] += usd
                skew[side + "_upnl_usd"] += upnl
                skew[side + "_wallets"] += 1
                if upnl > 0:
                    skew[side + "_in_profit_usd"] += usd
                add(side + "_entry", entry, usd)
                if liq and ((qty > 0 and liq < price) or (qty < 0 and liq > price)):
                    add(side + "_liq", liq, usd)
            for kind, side, px, usd in _exits(wallet, coin, price):
                add(f"{side}_{kind}", px, usd)
        out = {"bin": size, "p0": float(first * size), "n": n, "range": cfg.MAP_RANGE}
        out.update({key: [round(v) for v in vals] for key, vals in arrays.items()})
        out["skew"] = {key: round(v) for key, v in skew.items()}
        result[coin] = out
    return result
