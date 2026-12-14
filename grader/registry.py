"""Persistent polling priority and wallet observation times."""

from copy import deepcopy

from . import config as cfg
from .hlmap import matching_exit, new_exposure


class Registry:
    def __init__(self, state=None):
        state = state or {}
        self.wallets = deepcopy(state.get("wallets", {}))
        if state.get("exit_rules") != 2:
            # Previously cached orders lack proof of exit intent. Require a fresh poll.
            for wallet in self.wallets.values():
                if wallet["triggers"]:
                    wallet["triggers"], wallet["order_ms"] = [], None
        self.rotation = state.get("rotation", 0)
        self.seed_ms = state.get("seed_ms")

    def add(self, addr, seen_ms, value=None, pnl=None, src=None):
        """`src="stream"` marks a wallet found only on the live trade stream (it expires sooner when it holds
        nothing). Another source seeing the wallet removes the mark."""
        new = {"seen_ms": seen_ms, "value": 0, "pnl": None, "pnl_ms": None,
               "positions": {}, "position_ms": None, "triggers": [], "order_ms": None}
        if src == "stream":
            new["src"] = "stream"
        wallet = self.wallets.setdefault(addr, new)
        if src != "stream" and wallet is not new:
            wallet.pop("src", None)
        wallet["seen_ms"] = max(wallet["seen_ms"], seen_ms)
        if value is not None:
            wallet["value"] = value
        if pnl is not None and (wallet["pnl_ms"] is None or seen_ms - wallet["pnl_ms"] >= cfg.TAG_VALID_MS):
            self.record_pnl(addr, pnl, seen_ms)

    def choose(self, now_ms):
        self.expire(now_ms)
        rank = self.ranked()
        priority, rest = rank[:cfg.POSITION_PRIORITY], rank[cfg.POSITION_PRIORITY:]
        position_times = lambda addr: (self.wallets[addr]["position_ms"] or 0, -self.wallets[addr]["value"], addr)
        order_tail = priority[cfg.ORDER_PRIORITY:]
        picks = {
            "positions": priority + sorted(rest, key=position_times)[:cfg.POSITION_LIMIT - len(priority)],
            "orders": priority[:cfg.ORDER_PRIORITY] + order_tail[self.rotation::cfg.ORDER_ROTATIONS],
            "pnl": [a for a in rank if self.wallets[a]["pnl_ms"] is None
                    or now_ms - self.wallets[a]["pnl_ms"] >= cfg.DAY_MS][:cfg.PNL_LIMIT],
        }
        self.rotation = (self.rotation + 1) % cfg.ORDER_ROTATIONS
        return picks

    def ranked(self):
        def priority(a):
            wallet = self.wallets[a]
            positions = wallet["positions"]
            value = sum(p[3] for p in positions.values()) if wallet["position_ms"] is not None else wallet["value"]
            return (-value, -wallet["seen_ms"], a)
        return sorted(self.wallets, key=priority)

    def record_positions(self, addr, positions, now_ms):
        wallet = self.wallets[addr]
        if new_exposure(wallet["positions"], positions):
            wallet["order_ms"] = None
        wallet["positions"], wallet["position_ms"] = positions, now_ms
        # A position that closes or flips cannot resurrect its old stops on reopening.
        wallet["triggers"] = [o for o in wallet["triggers"] if matching_exit(o, positions)]
        if positions:
            wallet["seen_ms"] = max(wallet["seen_ms"], now_ms)

    def record_orders(self, addr, triggers, now_ms):
        wallet = self.wallets[addr]
        wallet["triggers"], wallet["order_ms"] = triggers, now_ms

    def record_pnl(self, addr, pnl, now_ms):
        self.wallets[addr].update(pnl=pnl, pnl_ms=now_ms)

    def order_coverage(self, now_ms, coins):
        """Denominator matches the positions eligible for this map. A poll can find zero orders."""
        out = {}
        for coin in coins:
            holders = [w for w in self.wallets.values() if w["positions"].get(coin)
                       and w["position_ms"] is not None and 0 <= now_ms - w["position_ms"] <= cfg.POSITION_MAX_AGE_MS]
            checked = [w for w in holders if w["order_ms"] is not None
                       and 0 <= now_ms - w["order_ms"] <= cfg.POSITION_MAX_AGE_MS]
            total = sum(w["positions"][coin][3] for w in holders)
            covered = sum(w["positions"][coin][3] for w in checked)
            out[coin] = {"holders": len(holders), "checked": len(checked),
                         "oldest_ms": max((now_ms - w["order_ms"] for w in checked), default=None),
                         "notional_share": covered / total if total else None}
        return out

    def wallets_for_map(self, now_ms):
        def fresh(value, age):
            return value is not None and 0 <= now_ms - value <= age

        out = {}
        for addr, w in self.wallets.items():
            positions = w["positions"] if fresh(w["position_ms"], cfg.POSITION_MAX_AGE_MS) else {}
            if positions:
                triggers = w["triggers"] if fresh(w["order_ms"], cfg.POSITION_MAX_AGE_MS) else []
                out[addr] = {"positions": positions, "triggers": triggers,
                             "pnl": w["pnl"] if fresh(w["pnl_ms"], cfg.TAG_VALID_MS) else None}
        return out

    def expire(self, now_ms):
        def limit(w):
            return cfg.STREAM_EXPIRY_MS if w.get("src") == "stream" and not w["positions"] else cfg.REGISTRY_EXPIRY_MS

        self.wallets = {a: w for a, w in self.wallets.items() if now_ms - w["seen_ms"] < limit(w)}
        for addr in self.ranked()[cfg.REGISTRY_LIMIT:]:
            del self.wallets[addr]

    def to_state(self):
        return {"exit_rules": 2, "wallets": deepcopy(self.wallets), "rotation": self.rotation, "seed_ms": self.seed_ms}
