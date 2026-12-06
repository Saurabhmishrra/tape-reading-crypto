"""M0 runner check: probe every data endpoint from the machine this runs on."""
import asyncio
import json
import os
import sys
import time
import urllib.error
import urllib.request

UA = "tape-reading-crypto/0.1"
TIMEOUT = 10
HL = "https://api.hyperliquid.xyz/info"


def _http(method, url, body=None, read=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"User-Agent": UA}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            r.read(read) if read else r.read()
            status = str(r.status)
    except urllib.error.HTTPError as e:
        status = f"HTTP {e.code}"
    except Exception as e:  # noqa: BLE001
        status = f"error: {type(e).__name__}: {e}"[:80]
    return status, int((time.monotonic() - t0) * 1000)


async def _ws_trades():
    import websockets

    t0 = time.monotonic()
    count = 0
    try:
        async with websockets.connect(
            "wss://api.hyperliquid.xyz/ws",
            additional_headers={"User-Agent": UA},
            open_timeout=TIMEOUT,
        ) as ws:
            await ws.send(json.dumps({"method": "subscribe",
                                      "subscription": {"type": "trades", "coin": "BTC"}}))
            end = time.monotonic() + 10
            while True:
                left = end - time.monotonic()
                if left <= 0:
                    break
                try:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), left))
                except asyncio.TimeoutError:
                    break
                if msg.get("channel") == "trades":
                    count += len(msg.get("data", []))
        status = f"ok, {count} trades in 10 s"
    except Exception as e:  # noqa: BLE001
        status = f"error: {type(e).__name__}: {e}"[:80]
    return status, int((time.monotonic() - t0) * 1000)


def probes():
    now = int(time.time() * 1000)
    return [
        ("hyperliquid info metaAndAssetCtxs", lambda: _http("POST", HL, {"type": "metaAndAssetCtxs"})),
        ("hyperliquid candleSnapshot BTC 1m", lambda: _http("POST", HL, {"type": "candleSnapshot", "req": {
            "coin": "BTC", "interval": "1m", "startTime": now - 600_000, "endTime": now}})),
        ("hyperliquid leaderboard (first 256 KB)", lambda: _http(
            "GET", "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard", read=256 * 1024)),
        ("hyperliquid ws trades BTC (10 s)", lambda: asyncio.run(_ws_trades())),
        ("coinbase BTC-USD ticker", lambda: _http("GET", "https://api.exchange.coinbase.com/products/BTC-USD/ticker")),
        ("coinbase BTC-USD book level 2", lambda: _http("GET", "https://api.exchange.coinbase.com/products/BTC-USD/book?level=2")),
        ("binance fapi premiumIndex", lambda: _http("GET", "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT")),
        ("binance api ticker/price", lambda: _http("GET", "https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT")),
        ("binance data-api.binance.vision ticker/price", lambda: _http("GET", "https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT")),
        ("bybit v5 tickers linear BTCUSDT", lambda: _http("GET", "https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT")),
        ("okx ticker BTC-USDT-SWAP", lambda: _http("GET", "https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT-SWAP")),
    ]


def main() -> int:
    lines = ["| endpoint | HTTP status / result | ms |", "|---|---|---|"]
    for name, fn in probes():
        status, ms = fn()
        lines.append(f"| {name} | {status} | {ms} |")
    table = "\n".join(lines)
    print(table)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(table + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
