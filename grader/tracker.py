"""Live wallet tracker: collect wallets from the trade stream and poll them on a tiered schedule.

Two daemon threads. `TradeStream` listens to BTC/ETH prints and remembers both counterparties of every print of at
least STREAM_MIN_USD. `Tracker` polls positions (and trigger orders for wallets holding a BTC/ETH position) with its
own rate-limited client, so the grade run's client and this one together stay inside the shared IP budget.
The grade run drains both once a minute (see run.py) and keeps the registry as the persistent record."""

import asyncio
from collections import deque
import json
import logging
from math import isfinite
import threading
import time

from . import config as cfg
from .contract import COINS
from .hlapi import ADDRESS, InfoClient
from .hlmap import classify_orders, parse_positions

WS_URL = "wss://api.hyperliquid.xyz/ws"
log = logging.getLogger(__name__)


def parse_trades(msg, min_usd=cfg.STREAM_MIN_USD, coins=COINS, default_ms=None):
    """Return [(address, trade_ms)] for both users of each BTC/ETH print of at least `min_usd`. Bad rows are ignored."""
    if not isinstance(msg, dict) or msg.get("channel") != "trades" or not isinstance(msg.get("data"), list):
        return []
    out = []
    for trade in msg["data"]:
        try:
            if trade.get("coin") not in coins:
                continue
            notional = float(trade["sz"]) * float(trade["px"])
            users = trade.get("users") or ()
            if not (isfinite(notional) and notional >= min_usd):
                continue
            ms = int(trade["time"]) if trade.get("time") is not None else default_ms
            if ms is None:
                ms = int(time.time() * 1000)
        except (AttributeError, TypeError, ValueError, KeyError):
            continue
        out.extend((u.lower(), ms) for u in users if isinstance(u, str) and ADDRESS.fullmatch(u))
    return out


class TradeStream:
    def __init__(self, min_usd=cfg.STREAM_MIN_USD, coins=COINS, connect=None, sleep=None):
        self.min_usd, self.coins = min_usd, tuple(coins)
        self._connect, self._sleep = connect, sleep
        self.lock = threading.Lock()
        self.found = {}
        # Keep a short bounded price tape only. Never persist users with prices.
        self.prices = {coin: deque(maxlen=120_000) for coin in self.coins}
        self.reconnects = 0
        self._delivered = False
        self.last_message = 0.0
        self.stop_event = threading.Event()
        self.thread = None

    def feed(self, msg):
        rows = parse_trades(msg, self.min_usd, self.coins)
        prints = []
        if isinstance(msg, dict) and msg.get("channel") == "trades" and isinstance(msg.get("data"), list):
            for trade in msg["data"]:
                try:
                    coin, t, px = trade["coin"], int(trade["time"]), float(trade["px"])
                    if coin in self.prices and isfinite(px) and px > 0 and t > 0:
                        prints.append((coin, t, px))
                except (TypeError, KeyError, ValueError, OverflowError):
                    continue
        with self.lock:
            for coin, t, px in prints:
                self.prices[coin].append((t, px))
            for addr, ms in rows:
                if ms > self.found.get(addr, 0):
                    self.found[addr] = ms
        return len(rows)

    def paths(self, coin, first, end):
        with self.lock:
            ticks = list(self.prices[coin])
        paths = {}
        for t, px in ticks:
            if first <= t < end:
                minute = t // cfg.MINUTE_MS * cfg.MINUTE_MS
                paths.setdefault(minute, []).append((t, px))
        return paths

    def drain(self):
        with self.lock:
            found, self.found = self.found, {}
        return found

    def start(self):
        self.thread = threading.Thread(target=lambda: asyncio.run(self._main()), name="trade-stream", daemon=True)
        self.thread.start()
        return self

    def stop(self):
        self.stop_event.set()

    async def _main(self):
        delay = 5
        while not self.stop_event.is_set():
            self._delivered = False
            try:
                await self._session()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # a dropped feed must only cost a reconnect
                log.warning("trade stream dropped: %s: %s", type(exc).__name__, str(exc)[:120])
            if self._delivered:  # it worked for a while: the next retry starts from the short delay
                delay = 5
            if self.stop_event.is_set():
                break
            self.reconnects += 1
            await (self._sleep or asyncio.sleep)(delay)
            delay = min(60, delay * 2)

    async def _session(self):
        """One connection; ends by an exception when the feed drops."""
        connect = self._connect
        if connect is None:
            from websockets.asyncio.client import connect as ws_connect
            connect = lambda: ws_connect(WS_URL, open_timeout=10, close_timeout=2, ping_interval=25)
        async with connect() as ws:
            # Never combine print fragments across a reconnect.
            with self.lock:
                for tape in self.prices.values():
                    tape.clear()
            for coin in self.coins:
                await ws.send(json.dumps({"method": "subscribe", "subscription": {"type": "trades", "coin": coin}}))
            while not self.stop_event.is_set():
                # BTC and ETH print constantly: a minute of silence means the connection is dead.
                message = await asyncio.wait_for(ws.recv(), 60)
                try:
                    parsed = json.loads(message)
                except ValueError:
                    continue
                self.last_message = time.monotonic()
                self._delivered = True
                self.feed(parsed)


def _has(positions):
    return any(c in positions for c in COINS)


class Tracker:
    def __init__(self, client=None, now_ms=lambda: int(time.time() * 1000), sleep=time.sleep,
                 weight_per_min=cfg.TRACKER_WEIGHT, idle_s=2.0):
        self.client = client or InfoClient(weight_per_min=weight_per_min)
        self.now_ms, self.sleep, self.idle_s = now_ms, sleep, idle_s
        self.lock = threading.Lock()
        self.wallets = {}
        self.prices = {}
        self.outbox = []
        self.order_polls = 0
        self.order_log = deque()  # (ms, weight) of order requests, for the share cap
        self.errors = 0
        self.consecutive = 0
        self.polled = {"positions": 0, "orders": 0}
        self.stop_event = threading.Event()
        self.thread = None

    # ---- schedule -------------------------------------------------------------------------------------------
    def _near(self, w):
        for coin, pos in w["positions"].items():
            price = self.prices.get(coin)
            if not price:
                continue
            liq = pos[2]
            if liq and abs(liq / price - 1) <= cfg.NEAR_RANGE:
                return True
        for order in w["triggers"]:
            price = self.prices.get(order["coin"])
            if price and abs(order["px"] / price - 1) <= cfg.NEAR_RANGE:
                return True
        return False

    def tier(self, w):
        if w["position_ms"] is None:
            return "new"
        if not _has(w["positions"]):
            return "flat"
        return "near" if self._near(w) else "holding"

    def position_due(self, w):
        """Time a wallet's positions are next due, or None for a never-polled wallet (due now)."""
        tier = self.tier(w)
        if tier == "new":
            return None
        every = {"near": cfg.NEAR_EVERY_MS, "holding": cfg.HOLD_EVERY_MS, "flat": cfg.FLAT_EVERY_MS}[tier]
        if tier == "flat" and w["trade_ms"] > w["position_ms"]:
            every = cfg.FLAT_TRADE_EVERY_MS
        return max(w["position_ms"] + every, w["retry_ms"])

    def next_positions(self, now):
        """What the map needs most: due near-liquidation wallets (most overdue first), then due holders (largest
        first, so a restart backlog refreshes the big positions before the long tail), then never-polled wallets
        (newest trade first), then due flat wallets (most overdue first)."""
        best = None
        for addr, w in self.wallets.items():
            due = self.position_due(w)
            if due is None:
                key = (2, -w["trade_ms"], addr) if w["retry_ms"] <= now else None
            elif due <= now:
                tier = self.tier(w)
                key = (0, due, addr) if tier == "near" else (1, -w["notional"], addr) if tier == "holding" else (3, due, addr)
            else:
                key = None
            if key and (best is None or key < best[0]):
                best = key, addr
        return best[1] if best else None

    def order_room(self, now):
        while self.order_log and self.order_log[0][0] <= now - 60_000:
            self.order_log.popleft()
        spent = sum(w for _, w in self.order_log)
        return spent + cfg.ORDER_WEIGHT <= cfg.ORDER_BUDGET_SHARE * self.client.limit

    def next_orders(self, now):
        """Every eighth request rotates through the least recently observed holders."""
        rotate = (self.order_polls + 1) % cfg.ORDER_ROTATE_EVERY == 0
        best = None
        for addr, w in self.wallets.items():
            if not _has(w["positions"]) or w["retry_ms"] > now:
                continue
            if w["order_ms"] is not None and now - w["order_ms"] < cfg.ORDER_EVERY_MS:
                continue
            priority = (not self._near(w), -w["notional"], addr)
            key = ((w["order_ms"] if w["order_ms"] is not None else -1), *priority) if rotate else priority
            if best is None or key < best[0]:
                best = key, addr
        return best[1] if best else None

    # ---- polling --------------------------------------------------------------------------------------------
    def step(self):
        """Poll the next due item. Returns False when nothing is due (or the order budget is used up)."""
        with self.lock:
            now = self.now_ms()
            if not self.prices:
                return False
            kind = addr = None
            if self.order_room(now) and (addr := self.next_orders(now)):
                kind = "orders"
            elif addr := self.next_positions(now):
                kind = "positions"
            if kind is None:
                return False
            if kind == "orders":
                self.order_polls += 1
                self.order_log.append((now, cfg.ORDER_WEIGHT))
        try:
            if kind == "positions":
                result = parse_positions(self.client.clearinghouse(addr))
            else:
                orders = self.client.open_orders(addr)
        except Exception as exc:
            self._failed(addr, exc)
            return True
        with self.lock:
            w = self.wallets.get(addr)
            self.consecutive = 0
            if w is None:
                return True
            done = self.now_ms()
            if kind == "positions":
                w["positions"], w["position_ms"], w["retry_ms"] = result, done, 0
                w["notional"] = sum(p[3] for p in result.values())
                self.outbox.append({"kind": "positions", "addr": addr, "positions": result, "ms": done})
                if not _has(result) and w["triggers"]:
                    w["triggers"], w["order_ms"] = [], done
                    self.outbox.append({"kind": "orders", "addr": addr, "triggers": [], "ms": done})
            else:
                try:
                    triggers = classify_orders(orders, w["positions"])
                except Exception as exc:
                    self._failed(addr, exc, locked=True)
                    return True
                w["triggers"], w["order_ms"], w["retry_ms"] = triggers, done, 0
                self.outbox.append({"kind": "orders", "addr": addr, "triggers": triggers, "ms": done})
            self.polled[kind] += 1
        return True

    def _failed(self, addr, exc, locked=False):
        def mark():
            self.errors += 1
            self.consecutive += 1
            if addr in self.wallets:
                self.wallets[addr]["retry_ms"] = self.now_ms() + cfg.TRACKER_RETRY_MS

        if locked:
            mark()
        else:
            with self.lock:
                mark()
        log.warning("tracker request failed (%d in a row): %s: %s", self.consecutive, type(exc).__name__, str(exc)[:120])
        self.sleep(min(60, 2 ** min(self.consecutive, 6)))

    def run_forever(self):
        while not self.stop_event.is_set():
            try:
                busy = self.step()
            except Exception:
                with self.lock:
                    self.errors += 1
                    self.consecutive += 1
                log.exception("tracker step failed")
                self.sleep(min(60, 2 ** min(self.consecutive, 6)))
                continue
            if not busy:
                self.sleep(self.idle_s)

    def start(self):
        self.thread = threading.Thread(target=self.run_forever, name="tracker", daemon=True)
        self.thread.start()
        return self

    def stop(self):
        self.stop_event.set()

    # ---- exchange with the grade run ------------------------------------------------------------------------
    def drain(self):
        with self.lock:
            out, self.outbox = self.outbox, []
        return out

    def sync(self, registry, prices, now_ms):
        """Learn wallets the registry has that we lack, forget the ones it dropped, and refresh prices."""
        with self.lock:
            if prices:
                self.prices = dict(prices)
            for addr, r in registry.wallets.items():
                w = self.wallets.get(addr)
                if w is None:
                    positions = r["positions"]
                    self.wallets[addr] = {
                        "trade_ms": r["seen_ms"], "position_ms": r["position_ms"], "order_ms": r["order_ms"],
                        "positions": positions, "triggers": r["triggers"], "retry_ms": 0,
                        "notional": sum(p[3] for p in positions.values())}
                    continue
                if r.get("src") == "stream":
                    w["trade_ms"] = max(w["trade_ms"], r["seen_ms"])
                # A run that failed after draining never saved what we reported: report it again.
                if (w["position_ms"] or 0) > (r["position_ms"] or 0):
                    self.outbox.append({"kind": "positions", "addr": addr, "positions": w["positions"],
                                        "ms": w["position_ms"]})
                if (w["order_ms"] or 0) > (r["order_ms"] or 0):
                    self.outbox.append({"kind": "orders", "addr": addr, "triggers": w["triggers"],
                                        "ms": w["order_ms"]})
            for addr in [a for a in self.wallets if a not in registry.wallets]:
                del self.wallets[addr]

    def stats(self):
        with self.lock:
            tiers = {}
            for w in self.wallets.values():
                tier = self.tier(w)
                tiers[tier] = tiers.get(tier, 0) + 1
            return {"wallets": len(self.wallets), "tiers": tiers, "errors": self.errors,
                    "polled": dict(self.polled), "weight_used": self.client.weight_used}
