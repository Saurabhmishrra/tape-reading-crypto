"""Discover wallets with sufficiently large BTC and ETH prints."""

import asyncio
import json
from math import isfinite

from .config import DISCOVERY_MIN_USD, DISCOVERY_SECONDS
from .contract import COINS
from .hlapi import ADDRESS

WS_URL = "wss://api.hyperliquid.xyz/ws"


def wallets_from_trade_msg(msg, min_usd=DISCOVERY_MIN_USD, coins=COINS):
    if msg.get("channel") != "trades":
        return set()
    wallets = set()
    for trade in msg.get("data", []):
        if trade.get("coin") not in coins:
            continue
        try:
            notional = float(trade["sz"]) * float(trade["px"])
        except (TypeError, ValueError, KeyError):
            continue
        if isfinite(notional) and notional >= min_usd:
            wallets.update(a.lower() for a in trade.get("users", []) if isinstance(a, str) and ADDRESS.fullmatch(a))
    return wallets


async def listen_trades(coins=COINS, seconds=DISCOVERY_SECONDS, min_usd=DISCOVERY_MIN_USD, found=None):
    """Collect wallets from large prints for `seconds`. Wallets seen so far are added to `found` as they arrive, so a
    dropped feed (any exception) still leaves what was heard; the exception then propagates to the caller."""
    from websockets.asyncio.client import connect

    wallets = found if found is not None else set()
    try:
        async with asyncio.timeout(seconds):
            async with connect(WS_URL, open_timeout=min(10, seconds), close_timeout=2, ping_interval=25) as ws:
                for coin in coins:
                    await ws.send(json.dumps({"method": "subscribe", "subscription": {"type": "trades", "coin": coin}}))
                async for message in ws:
                    try:
                        parsed = json.loads(message)
                    except ValueError:
                        continue
                    wallets.update(wallets_from_trade_msg(parsed, min_usd, coins))
    except TimeoutError:
        pass
    return wallets
