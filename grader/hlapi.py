# Adapted from tape_reader/hlseed.py
"""Bounded public Hyperliquid requests and streaming leaderboard parsing."""

import codecs
from collections import deque
import heapq
import json
from math import ceil
import re
import time
import urllib.error
import urllib.request

from . import config as cfg

INFO_URL = "https://api.hyperliquid.xyz/info"
SEED_URL = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"
SECONDS_PER_WINDOW = 60
REQUEST_TIMEOUT = 8
ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}\Z")
_ROW_MARK = '"ethAddress"'
_ADDR = re.compile(r'"ethAddress"\s*:\s*"(0x[0-9a-fA-F]{40})"')
_FIELD_NUM = r'"?(-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)'
_VALUE = re.compile(r'"accountValue"\s*:\s*' + _FIELD_NUM)
_PNL = re.compile(r'"allTime"\s*,\s*\{[^{}]*?"pnl"\s*:\s*' + _FIELD_NUM, re.DOTALL)


class DeadlineExceeded(TimeoutError):
    pass


def urllib_transport(body):
    req = urllib.request.Request(INFO_URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as response:
        return json.load(response)


class InfoClient:
    def __init__(self, transport=urllib_transport, clock=time.monotonic, sleep=time.sleep,
                 weight_per_min=cfg.WEIGHT_PER_MINUTE):
        self.transport, self.clock, self.sleep = transport, clock, sleep
        self.limit = weight_per_min
        self.log = deque()
        self.total = 0
        self.weight_used = 0
        self.deadline = float("inf")

    def _wait(self, seconds):
        if self.clock() + seconds + REQUEST_TIMEOUT > self.deadline:
            raise DeadlineExceeded("remaining run time is less than the request budget")
        if seconds > 0:
            self.sleep(seconds)

    def _reserve(self, weight):
        if weight > self.limit:
            raise ValueError("request exceeds the full per-minute weight budget")
        while True:
            now = self.clock()
            while self.log and self.log[0][0] <= now - SECONDS_PER_WINDOW:
                self.total -= self.log.popleft()[1]
            if self.total + weight <= self.limit:
                self._wait(0)
                self.log.append((now, weight))
                self.total += weight
                self.weight_used += weight
                return
            self._wait(self.log[0][0] + SECONDS_PER_WINDOW - now)

    def post(self, body: dict, weight: int):
        for attempt in range(4):
            self._reserve(weight)
            try:
                return self.transport(body)
            except urllib.error.HTTPError as exc:
                if attempt == 3 or (exc.code != 429 and exc.code < 500):
                    raise
            except (urllib.error.URLError, TimeoutError):
                if attempt == 3:
                    raise
            self._wait(2 ** attempt)

    def meta_ctxs(self):
        return self.post({"type": "metaAndAssetCtxs"}, 20)

    def candles(self, coin, interval, start_ms, end_ms):
        span = cfg.DAY_MS if interval == "1d" else cfg.MINUTE_MS
        count = min(cfg.CANDLE_LIMIT, max(0, (end_ms - start_ms) // span + 1))
        # Reserve for both the base request and the documented per-60-candles weight.
        return self.post({"type": "candleSnapshot", "req": {"coin": coin, "interval": interval,
                         "startTime": start_ms, "endTime": end_ms}}, 20 + ceil(count / 60))

    def clearinghouse(self, addr):
        return self.post({"type": "clearinghouseState", "user": addr}, 2)

    def open_orders(self, addr):
        return self.post({"type": "frontendOpenOrders", "user": addr}, 20)

    def portfolio(self, addr):
        return self.post({"type": "portfolio", "user": addr}, 20)


def urllib_stream():
    decoder = codecs.getincrementaldecoder("utf-8")()
    with urllib.request.urlopen(SEED_URL, timeout=15) as stream:
        while chunk := stream.read(256 * 1024):
            yield decoder.decode(chunk)
        yield decoder.decode(b"", final=True)


def stream_leaderboard(fetch=urllib_stream, top_n=cfg.SEED_LIMIT, min_usd=cfg.SEED_MIN_USD):
    if top_n <= 0:
        return []
    heap = []
    tail = ""

    def add(row):
        addr, value, pnl = _ADDR.search(row), _VALUE.search(row), _PNL.search(row)
        if not addr or not value or float(value[1]) < min_usd:
            return
        item = (float(value[1]), addr[1].lower(), float(pnl[1]) if pnl else 0.0)
        if len(heap) < top_n:
            heapq.heappush(heap, item)
        elif item[:2] > heap[0][:2]:
            heapq.heapreplace(heap, item)

    for chunk in fetch():
        data = tail + chunk
        starts = [m.start() for m in re.finditer(_ROW_MARK, data)]
        for start, end in zip(starts, starts[1:]):
            add(data[start:end])
        tail = data[starts[-1]:] if starts else data[-len(_ROW_MARK):]
        if len(tail) > 60_000:
            tail = tail[-len(_ROW_MARK):]
    if tail.startswith(_ROW_MARK):
        add(tail)
    return [(address, value, pnl) for value, address, pnl in sorted(heap, reverse=True)]
