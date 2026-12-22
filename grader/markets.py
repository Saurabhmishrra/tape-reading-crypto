"""Publish an OI universe from the public contracts used by Tape reading."""
import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
from math import isfinite
from pathlib import Path
import re
from threading import Event, Lock
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

MIN_OI = 10_000_000
# Ticker matches with a different underlying or price convention. Only re-enable
# after confirming the venue's contract and supplying any required unit conversion.
EXCLUDED_FEEDS = {("META", "coinbase_spot"), ("LIT", "kraken_spot"),
                  ("QNT", "okx_perp"), ("OPENAI", "okx_perp")}
BINANCE = "https://fapi.binance.com/fapi/v1"
OKX = "https://www.okx.com/api/v5/public"
BYBIT = "https://api.bybit.com/v5/market/tickers"
DERIBIT = "https://www.deribit.com/api/v2/public"
HL = "https://api.hyperliquid.xyz/info"
COIN = re.compile(r"^[A-Z0-9]{1,18}$")
LOT = {
    "1000" + name: (name, 1000)
    for name in ("BONK", "PEPE", "FLOKI", "SHIB", "LUNC", "SATS", "RATS", "XEC", "CAT", "CHEEMS", "WHY", "DOGS", "NEIRO")
}
LOT.update({"1000000MOG": ("MOG", 1_000_000), "1MBABYDOGE": ("BABYDOGE", 1_000_000)})
LOT.update({"k" + name: (name, 1000) for name in ("PEPE", "SHIB", "BONK", "LUNC", "FLOKI", "DOGS", "NEIRO")})


@dataclass(frozen=True)
class Contract:
    venue: str
    wire: str
    base: str
    price: float
    oi: float
    scale: float = 1
    linear: bool = False


def read(url, params=None, body=None):
    target = f"{url}?{urlencode(params)}" if params else url
    headers = {"User-Agent": "Tape-reading-market-catalog/1.0", "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(target, json.dumps(body).encode() if body is not None else None, headers)
    with urlopen(request, timeout=10) as response:
        return json.load(response)


def number(value):
    try:
        value = float(value)
        return value if isfinite(value) and value > 0 else 0.0
    except (TypeError, ValueError):
        return 0.0


def symbol(base):
    return LOT.get(base, ("BTC" if base == "XBT" else base.upper(), 1))


def binance():
    listing = read(f"{BINANCE}/exchangeInfo")["symbols"]
    prices = {row["symbol"]: number(row["markPrice"]) for row in read(f"{BINANCE}/premiumIndex")}
    symbols = [row for row in listing if row["contractType"] == "PERPETUAL"
               and row["status"] == "TRADING" and row["quoteAsset"] == "USDT"]
    stop = Event()
    gate = Lock()
    next_start = 0.0

    def interest(row):
        nonlocal next_start
        with gate:
            if stop.is_set():
                return None
            wait = next_start - time.monotonic()
            if wait > 0 and stop.wait(wait):
                return None
            next_start = time.monotonic() + 0.25
        name = row["symbol"]
        try:
            payload = read(f"{BINANCE}/openInterest", {"symbol": name})
            mark = prices.get(name)
            if mark is None or not mark or payload.get("symbol") != name or "openInterest" not in payload:
                raise ValueError(f"missing Binance mark or OI for {name}")
            return Contract("binance_perp", name[:-4], row["baseAsset"], mark, number(payload["openInterest"]) * mark)
        except HTTPError as exc:
            if exc.code in (418, 429):
                stop.set()
            raise

    with ThreadPoolExecutor(max_workers=5) as pool:
        try:
            return list(pool.map(interest, symbols))
        except Exception:
            stop.set()
            raise


def bybit():
    payload = read(BYBIT, {"category": "linear"})
    if payload["retCode"] != 0:
        raise ValueError(f"Bybit API error {payload['retCode']}")
    rows = payload["result"]["list"]
    contracts = []
    for row in rows:
        instrument = row["symbol"]
        if not instrument.endswith("USDT") or row.get("deliveryTime") not in ("0", 0, None, ""):
            continue
        mark = number(row["markPrice"])
        # The documented openInterestValue counts both sides. The single-side field is the USD notional.
        usd = number(row["singleOpenInterestValue"]) if "singleOpenInterestValue" in row else number(row["openInterestValue"]) / 2
        contracts.append(Contract("bybit_perp", instrument[:-4], instrument[:-4], mark, usd))
    return contracts


def okx_data(resource, inst_type):
    payload = read(f"{OKX}/{resource}", {"instType": inst_type})
    if payload["code"] != "0":
        raise ValueError(f"OKX API error {payload['code']}")
    return payload["data"]


def okx():
    swaps = {row["instId"]: row for row in okx_data("instruments", "SWAP") if row["state"] == "live"}
    contracts = []
    for row in okx_data("open-interest", "SWAP"):
        name = row["instId"]
        if not name.endswith("-USDT-SWAP") or name not in swaps:
            continue
        base = name.removesuffix("-USDT-SWAP")
        units = number(row["oiCcy"])
        usd = number(row["oiUsd"])
        spec = swaps[name]
        if spec.get("ctValCcy") != base:
            continue
        scale = number(spec["ctVal"]) * (number(spec.get("ctMult")) or 1)
        contracts.append(Contract("okx_perp", base, base, usd / units if units else 0, usd, scale))
    return contracts


def bitget():
    reply = read("https://api.bitget.com/api/v2/mix/market/tickers", {"productType": "USDT-FUTURES"})
    if reply["code"] != "00000":
        raise ValueError(f"Bitget API error {reply['code']}")
    return [
        Contract("bitget_perp", r["symbol"][:-4], r["symbol"][:-4], number(r["markPrice"]),
                 number(r["holdingAmount"]) * number(r["markPrice"]))
        for r in reply["data"] if r["symbol"].endswith("USDT") and not number(r.get("deliveryTime"))
    ]


def hyperliquid():
    meta, contexts = read(HL, body={"type": "metaAndAssetCtxs"})
    # openInterest counts the long and the short of every contract. Half of it is the one-sided notional.
    return [
        Contract("hyperliquid_perp", m["name"], m["name"], number(r["markPx"]),
                 number(r["openInterest"]) / 2 * number(r["markPx"]))
        for m, r in zip(meta["universe"], contexts, strict=True)
        if not m.get("isDelisted")
    ]


def deribit():
    contracts = []
    for currency in ("BTC", "ETH", "USDC", "USDT"):
        rows = read(f"{DERIBIT}/get_book_summary_by_currency", {"currency": currency, "kind": "future"})["result"]
        for row in rows:
            name = row["instrument_name"]
            if not name.endswith("-PERPETUAL"):
                continue
            base = row.get("base_currency")
            quote = row.get("quote_currency")
            if not base or quote not in ("USD", "USDC", "USDT"):
                continue
            mark = number(row["mark_price"])
            oi = number(row["open_interest"])
            linear = quote != "USD"
            contracts.append(Contract("deribit_perp", name.removesuffix("-PERPETUAL"), base,
                                      mark, oi * mark if linear else oi, linear=linear))
    return contracts


def spot_feeds():
    tasks = {
        "binance_spot": lambda: {
            r["baseAsset"] for r in read("https://data-api.binance.vision/api/v3/exchangeInfo",
                                        {"permissions": "SPOT", "showPermissionSets": "false"})["symbols"]
            if r["status"] == "TRADING" and r["quoteAsset"] == "USDT" and r["isSpotTradingAllowed"]
        },
        "bybit_spot": lambda: {
            r["symbol"][:-4] for r in read(BYBIT, {"category": "spot"})["result"]["list"]
            if r["symbol"].endswith("USDT") and number(r["bid1Price"]) and number(r["ask1Price"])
        },
        "okx_spot": lambda: {r["baseCcy"] for r in okx_data("instruments", "SPOT")
                             if r["quoteCcy"] == "USDT" and r["state"] == "live"},
        "coinbase_spot": lambda: {
            r["base_currency"] for r in read("https://api.exchange.coinbase.com/products")
            if r["quote_currency"] == "USD" and r["status"] == "online" and not r["trading_disabled"]
        },
        "kraken_spot": lambda: {
            r["wsname"].split("/")[0].replace("XBT", "BTC") for r in read("https://api.kraken.com/0/public/AssetPairs")["result"].values()
            if r.get("wsname", "").endswith("/USD") and r.get("status") == "online"
        },
        "bitfinex_spot": lambda: {
            pair[:-3].removesuffix(":") for pair in read("https://api-pub.bitfinex.com/v2/conf/pub:list:pair:exchange")[0]
            if pair.endswith("USD")
        },
    }
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        jobs = {venue: pool.submit(lookup) for venue, lookup in tasks.items()}
        return {venue: task.result() for venue, task in jobs.items()}


def assemble(contracts, spots, now_ms):
    totals = defaultdict(lambda: defaultdict(float))
    prices = defaultdict(list)
    feeds = defaultdict(dict)
    seen = set()
    for item in sorted(contracts, key=lambda item: item.oi, reverse=True):
        coin, units = symbol(item.base)
        key = (item.venue, item.wire)
        if (coin, item.venue) in EXCLUDED_FEEDS:
            continue
        if not COIN.fullmatch(coin) or key in seen or not item.scale or not item.wire:
            continue
        seen.add(key)
        totals[coin][item.venue] += item.oi
        if item.price > 0:
            prices[coin].append((item.oi, item.price / units))
        feeds[coin].setdefault(item.venue, {"wire": item.wire, "units": units, "scale": item.scale, "linear": item.linear})
    universe = []
    for coin, venue_oi in totals.items():
        total = sum(venue_oi.values())
        if round(total) <= MIN_OI or not prices[coin]:
            continue
        for venue, bases in spots.items():
            if coin in bases and (coin, venue) not in EXCLUDED_FEEDS:
                feeds[coin][venue] = {"wire": coin, "units": 1, "scale": 1, "linear": False}
        universe.append({"coin": coin, "oi_usd": round(total), "price": max(prices[coin])[1],
                         "oi": {venue: round(value) for venue, value in venue_oi.items()}, "feeds": feeds[coin]})
    return {"version": 1, "generated_ms": now_ms,
            "markets": sorted(universe, key=lambda market: (-market["oi_usd"], market["coin"]))}


def collect():
    readers = (binance, bybit, okx, bitget, hyperliquid, deribit)
    with ThreadPoolExecutor(max_workers=len(readers) + 1) as pool:
        sources = {fn.__name__: pool.submit(fn) for fn in readers}
        spot = pool.submit(spot_feeds)
        contracts = []
        for venue, source in sources.items():
            rows = source.result()
            if not any(row.oi > 0 for row in rows):
                raise ValueError(f"No positive OI from {venue}")
            print(f"{venue}: {len(rows)} perpetuals", flush=True)
            contracts.extend(rows)
        return assemble(contracts, spot.result(), int(time.time() * 1000))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    catalog = collect()
    path = args.output
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(catalog, separators=(",", ":"), allow_nan=False) + "\n")
    temp.replace(path)
    print(f"{len(catalog['markets'])} markets above $10M")


if __name__ == "__main__":
    main()
