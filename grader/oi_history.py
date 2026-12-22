"""Archive complete one-sided OI snapshots for the dashboard's selected perpetual contracts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
import re
import sqlite3
import threading
import time
from urllib.error import HTTPError
from . import markets

DB = os.getenv("OI_DB", "/data/oi.sqlite3")
CATALOG = "https://raw.githubusercontent.com/Saurabhmishrra/tape-reading-crypto/refs/heads/market-data/markets.json"
MINUTE = 60_000
KEEP = 8 * 60 * MINUTE
COIN = re.compile(r"[A-Z0-9]{1,18}")
SCHEMA = """CREATE TABLE IF NOT EXISTS samples (
    coin TEXT, contracts TEXT, t INTEGER, usd REAL NOT NULL, PRIMARY KEY(coin,t)
) WITHOUT ROWID"""
COMPONENTS = """CREATE TABLE IF NOT EXISTS components (
    coin TEXT, contracts TEXT, t INTEGER, legs TEXT NOT NULL, PRIMARY KEY(coin,t)
) WITHOUT ROWID"""
PERPS = {"binance_perp", "bybit_perp", "okx_perp", "bitget_perp", "deribit_perp", "hyperliquid_perp"}


def selections(catalog):
    result = {}
    for m in [*catalog.get("additional_markets", []), *catalog["markets"]]:
        coin = m["coin"]
        feeds = {v: spec["wire"] for v, spec in m["feeds"].items()
                 if v in PERPS and (coin, v) not in markets.EXCLUDED_FEEDS}
        if COIN.fullmatch(coin) and feeds and all(re.fullmatch(r"[A-Za-z0-9_]{1,28}", w) for w in feeds.values()):
            result[coin] = feeds
    if not result:
        raise ValueError("Empty market catalog")
    return result


def binance_selected(wires, deadline=None):
    # Allow reads to overlap while retaining one start per 260 ms across all workers.
    # Leave the request timeout inside the sweep budget. Rotate the tail on very large lists.
    if deadline is None:
        deadline = time.monotonic() + 59
    prices = {r["symbol"]: (markets.number(r["markPrice"]), r.get("time"))
              for r in markets.read(markets.BINANCE + "/premiumIndex")}
    priority = sorted(set(wires) & {"BTC", "ETH"})
    rest = sorted(set(wires) - set(priority))
    offset = (int(time.time() // 60) * 73) % max(1, len(rest))
    stop = threading.Event()
    lock = threading.Lock()
    next_start = 0.0

    def interest(wire):
        nonlocal next_start
        with lock:
            wait = max(0, next_start - time.monotonic())
            if time.monotonic() + wait + 10 >= deadline or stop.wait(wait):
                return None
            next_start = time.monotonic() + 0.26
        symbol = wire + "USDT"
        try:
            row = markets.read(markets.BINANCE + "/openInterest", {"symbol": symbol})
            mark, marked = prices.get(symbol, (0, None))
            now = time.time() * 1000
            if row.get("symbol") == symbol and all(isinstance(t, (float, int)) and -2000 <= now - t <= 180_000
                                                   for t in (marked, row.get("time"))):
                return (mark * markets.number(row.get("openInterest")), mark / markets.symbol(wire)[1])
        except HTTPError as exc:
            if exc.code in (418, 429):
                stop.set()
        except (TimeoutError, OSError, ValueError):
            pass
        return None

    order = priority + rest[offset:] + rest[:offset]
    with ThreadPoolExecutor(max_workers=5) as pool:
        return {("binance_perp", wire): value for wire, value in zip(order, pool.map(interest, order))
                if value is not None}


def bulk(reader):
    # Inverse Deribit OI is already in fixed USD face units.
    return {(r.venue, r.wire): (r.oi, 1 if r.venue == "deribit_perp" and not r.linear
                                  else r.price / markets.symbol(r.base)[1]) for r in reader()}


def amounts_for(universe, deadline=None):
    wires = {feeds["binance_perp"] for feeds in universe.values() if "binance_perp" in feeds}
    amounts = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        jobs = [pool.submit(bulk, reader) for reader in
                (markets.bybit, markets.okx, markets.bitget, markets.hyperliquid, markets.deribit)]
        jobs.append(pool.submit(binance_selected, wires, deadline))
        for job in jobs:
            try:
                amounts.update(job.result())
            except Exception as exc:
                print("Venue unavailable", type(exc).__name__, flush=True)
    return amounts


def complete_rows(universe, amounts, minute):
    for coin, feeds in universe.items():
        values = [amounts.get(pair) for pair in feeds.items()]
        if all(isinstance(v, (int, float)) and math.isfinite(v) and v > 0 for v in values):
            signature = ",".join(sorted(f"{v}:{wire}" for v, wire in feeds.items()))
            yield coin, signature, minute, sum(values)


def store_samples(db, universe, observations, minute):
    amounts = {key: value[0] for key, value in observations.items()}
    rows = list(complete_rows(universe, amounts, minute))
    for coin, signature, t, usd in rows:
        if not db.execute("INSERT OR IGNORE INTO samples VALUES (?, ?, ?, ?)", (coin, signature, t, usd)).rowcount:
            continue
        legs = {}
        for venue, wire in universe[coin].items():
            amount, mark = observations[venue, wire]
            if math.isfinite(mark) and mark > 0:
                legs[venue] = [amount / mark, mark]
        if len(legs) == len(universe[coin]):
            db.execute("INSERT INTO components VALUES (?, ?, ?, ?)", (coin, signature, t, json.dumps(legs)))
    db.execute("DELETE FROM samples WHERE t < ?", (minute - KEEP,))
    db.execute("DELETE FROM components WHERE t < ?", (minute - KEEP,))
    return len(rows)


def halve_hyperliquid(db):
    """Correct history recorded while Hyperliquid was stored as longs plus shorts. user_version marks it as done."""
    if db.execute("PRAGMA user_version").fetchone()[0]:
        return
    mixed = "contracts LIKE '%hyperliquid_perp:%'"
    # One market at a time: the recorder runs in a 60 MB container.
    for coin, in db.execute(f"SELECT DISTINCT coin FROM samples WHERE {mixed}").fetchall():
        for t, legs in db.execute("SELECT t,legs FROM samples LEFT JOIN components USING(coin,contracts,t) "
                                  f"WHERE coin=? AND {mixed}", (coin,)).fetchall():
            if legs is None:  # only the total was kept, so Hyperliquid's part is unknown
                db.execute("DELETE FROM samples WHERE coin=? AND t=?", (coin, t))
                continue
            legs = json.loads(legs)
            quantity, mark = legs["hyperliquid_perp"]
            legs["hyperliquid_perp"] = [quantity / 2, mark]
            db.execute("UPDATE samples SET usd=? WHERE coin=? AND t=?", (sum(q * m for q, m in legs.values()), coin, t))
            db.execute("UPDATE components SET legs=? WHERE coin=? AND t=?", (json.dumps(legs), coin, t))
    db.execute("PRAGMA user_version = 1")


def collect_forever():
    universe, refreshed = {}, 0
    while True:
        started = time.time()
        deadline = time.monotonic() + 59
        try:
            if not universe or started - refreshed >= 900:
                try:
                    universe = selections(markets.read(CATALOG))
                    refreshed = started
                except Exception:
                    if not universe:
                        raise
            amounts = amounts_for(universe, deadline)
            # Discard slow sweeps rather than treating old venue responses as one current sample.
            if time.time() - started < 60:
                minute = int(started // 60) * MINUTE
                with closing(sqlite3.connect(DB)) as db, db:
                    count = store_samples(db, universe, amounts, minute)
                print(f"Recorded {count}/{len(universe)} markets at {minute}", flush=True)
        except Exception as exc:
            print("OI collection unavailable", type(exc).__name__, flush=True)
        time.sleep(max(1, 60 - time.time() % 60))


def latest_totals(db, now_ms):
    # Complete baskets only. Use a per-market timestamp so a missed venue
    # cannot make an old total look as recent as the last successful sweep.
    rows = db.execute("""SELECT coin,contracts,t,usd FROM samples WHERE t >= ?
                         AND t <= ? ORDER BY t""", (now_ms - 3 * MINUTE, now_ms))
    return {coin: [signature, t, round(usd)] for coin, signature, t, usd in rows}


class History(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        coin = self.path.removeprefix("/")
        if coin == "latest":
            with closing(sqlite3.connect(DB)) as db:
                return self.respond(dict(version=1, totals=latest_totals(db, int(time.time()*1000))))
        if not COIN.fullmatch(coin):
            return self.send_error(404)
        with closing(sqlite3.connect(DB)) as db:
            rows = db.execute("SELECT contracts,t,usd,legs FROM samples LEFT JOIN components USING(coin,contracts,t) WHERE coin=? AND t>=? ORDER BY t",
                              (coin, time.time()*1000 - KEEP)).fetchall()
        # Older rows for a different set of contracts have a different denominator.
        signature = rows[-1][0] if rows else ""
        points = [[t, round(usd)] for key, t, usd, _ in rows if key == signature]
        components = {t: json.loads(legs) for key, t, _, legs in rows if key == signature and legs}
        # Version 2: Hyperliquid is one-sided. Pages that still count it twice ignore this history.
        self.respond(dict(version=2, coin=coin, contracts=signature, points=points, components=components))

    def respond(self, payload):
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(200)
        for name, value in [("Content-Type", "application/json"), ("Content-Length", str(len(body))),
                            ("Cache-Control", "public, max-age=15"), ("Access-Control-Allow-Origin", "*")]:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    with closing(sqlite3.connect(DB)) as conn:
        conn.execute(SCHEMA)
        conn.execute(COMPONENTS)
        with conn:
            halve_hyperliquid(conn)
    threading.Thread(target=collect_forever, daemon=True).start()
    ThreadingHTTPServer(("", 8096), History).serve_forever()
