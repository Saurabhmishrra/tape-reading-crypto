# Adapted from tape_reader/episodes.py
"""Point-in-time level experiments on closed one-minute candles."""

from dataclasses import asdict, dataclass
from math import log, log1p
import random

from . import config as cfg
from .contract import bucket_label

Candle = tuple[int, float, float, float, float]


def placebo_levels(ep_id: str, level: float, ref: float, s: int, far: float | None):
    rng = random.Random(ep_id)
    distance = max(abs(level - ref), ref * cfg.MIN_PLACEBO_DISTANCE)
    width = None if far is None else abs(far - level)
    result = []
    for _ in range(cfg.PLACEBOS):
        px = ref - s * distance * rng.uniform(1 - cfg.PLACEBO_SPREAD, 1 + cfg.PLACEBO_SPREAD)
        result.append((px, None if width is None else px - s * width))
    return result


def level_key(level, t_ms):
    kind, price = level["type"], level["price"]
    if kind in cfg.CLUSTER_TYPES:
        # A fixed percentage grid stays stable as the reference price moves.
        key = round(log(price) / log1p(cfg.CLUSTER_KEY_STEP))
    elif kind in ("pivot", "stop_pool"):
        key = f'{level["name"]}:{t_ms // cfg.DAY_MS}'
    else:
        key = int(price)
    return f'{level["coin"]}:{kind}:{level["scope"] or "-"}:{key}'


@dataclass
class Episode:
    id: str
    parent_id: str | None
    coin: str
    type: str
    scope: str | None
    bucket: str
    level: float
    far: float | None
    ref_px: float
    open_ms: int
    snapshot_age_s: float
    key: str
    s: int
    closest: float
    ends_ms: int
    touched: bool = False
    label: str | None = None
    swept_ms: int | None = None
    swept_extreme: float | None = None
    best_reversal: float = 0.0
    rev15_bps: float | None = None
    rev60_bps: float | None = None
    mfe15_bps: float = 0.0
    mae15_bps: float = 0.0
    mfe60_bps: float = 0.0
    mae60_bps: float = 0.0

    def advance(self, candle: Candle):
        t, _, high, low, close = candle
        near, away = (low, high) if self.s > 0 else (high, low)
        if t <= self.open_ms + cfg.EPISODE_MS:
            adverse = self.s * (self.ref_px - near) / self.ref_px * 10_000
            favorable = self.s * (away - self.ref_px) / self.ref_px * 10_000
            self.mfe60_bps = max(self.mfe60_bps, favorable)
            self.mae60_bps = max(self.mae60_bps, adverse)
            if t <= self.open_ms + cfg.CHECKPOINT_MS:
                self.mfe15_bps, self.mae15_bps = self.mfe60_bps, self.mae60_bps

            if self.s * (near - self.closest) < 0:
                self.closest = near
            self.touched |= self.s * (near - self.level) <= self.level * cfg.TOUCH + 1e-12
            if self.swept_ms is None and self.far is not None and self.s * (near - self.far) <= 0:
                self.swept_ms, self.swept_extreme = t, near
                self.ends_ms = t + cfg.EPISODE_MS
                self.label = self.label or "swept"
            if self.label is None:
                if self.far is None and self.s * (near - self.level) <= -self.level * cfg.BREAK + 1e-12:
                    self.label = "broken"
                elif self.s * (away - self.closest) >= self.closest * cfg.REVERSE - 1e-12:
                    self.label = "held" if self.touched else "front_run_hold"

        if self.swept_ms is not None:
            if self.s * (near - self.swept_extreme) < 0:
                self.swept_extreme = near
            factor = self.s * 10_000 / self.swept_extreme
            self.best_reversal = max(self.best_reversal, factor * (away - self.swept_extreme))
            elapsed = t - self.swept_ms
            if elapsed == cfg.CHECKPOINT_MS:
                self.rev15_bps = factor * (close - self.swept_extreme)
            if elapsed == cfg.EPISODE_MS:
                self.rev60_bps = factor * (close - self.swept_extreme)

    def row(self, close_ms, status="closed"):
        return {
            "id": self.id, "parent_id": self.parent_id, "placebo": self.parent_id is not None,
            "coin": self.coin, "type": self.type, "scope": self.scope,
            "side": "support" if self.s > 0 else "resistance", "bucket": self.bucket,
            "level": self.level, "far": self.far, "ref_px": self.ref_px, "open_ms": self.open_ms,
            "close_ms": close_ms, "label": self.label or "none", "touched": self.touched,
            "swept_ms": self.swept_ms, "rev15_bps": self.rev15_bps, "rev60_bps": self.rev60_bps,
            "mfe15_bps": self.mfe15_bps, "mae15_bps": self.mae15_bps,
            "mfe60_bps": self.mfe60_bps, "mae60_bps": self.mae60_bps,
            "snapshot_age_s": self.snapshot_age_s, "status": status,
        }


class EpisodeBook:
    def __init__(self, state=None):
        state = state or {}
        self.active = [Episode(**row) for row in state.get("active", [])]
        self.disarmed = {coin: dict(values) for coin, values in state.get("disarmed", {}).items()}
        self.last_close = dict(state.get("last_close", {}))
        self.last_t = dict(state.get("last_t", {}))

    def open_real(self):
        return [e for e in self.active if e.parent_id is None]

    def open_placebos(self, parent_id):
        return [e for e in self.active if e.parent_id == parent_id]

    def to_state(self):
        return {
            "active": [asdict(ep) for ep in self.active],
            "disarmed": {coin: dict(values) for coin, values in self.disarmed.items()},
            "last_close": self.last_close.copy(), "last_t": self.last_t.copy(),
        }

    def process(self, coin: str, candles: list[Candle], snapshots: list[dict]):
        other = [e for e in self.active if e.coin != coin]
        active = [e for e in self.active if e.coin == coin]
        closed = []
        arms = self.disarmed.setdefault(coin, {})
        previous = self.last_close.get(coin)
        last_t = self.last_t.get(coin)
        snap_idx = -1
        for candle in candles:
            t, _, _, _, close = candle
            if last_t is not None and t <= last_t:
                continue
            if last_t is not None and t > last_t + cfg.MINUTE_MS:
                closed.extend(ep.row(last_t, "stale") for ep in active)
                active.clear()
                previous = None
            while snap_idx + 1 < len(snapshots) and snapshots[snap_idx + 1]["snapshot_ms"] < t:
                snap_idx += 1
            remaining = []
            for ep in active:
                ep.advance(candle)
                if t >= ep.ends_ms:
                    closed.append(ep.row(ep.ends_ms))
                else:
                    remaining.append(ep)
            active = remaining

            if previous is not None and snap_idx >= 0:
                snap = snapshots[snap_idx]
                keys = {ep.key for ep in active if ep.parent_id is None}
                for level in snap["levels"]:
                    if level["coin"] != coin:
                        continue
                    key = level_key(level, t)
                    episode = self._open(level, key, candle, previous, snap["snapshot_ms"], keys, arms)
                    if episode is not None:
                        keys.add(key)
                        arms[key] = episode.level
                        active.append(episode)
                        for idx, (px, far) in enumerate(placebo_levels(
                            episode.id, episode.level, episode.ref_px, episode.s, episode.far
                        )):
                            active.append(self._placebo(episode, idx, px, far))
            arms = {key: price for key, price in arms.items() if abs(close - price) < price * cfg.REARM}
            previous, last_t = close, t

        self.active = other + active
        self.disarmed[coin] = arms
        if last_t is not None:
            self.last_close[coin], self.last_t[coin] = previous, last_t
        return closed

    @staticmethod
    def _open(level, key, candle, previous, snap_t, keys, arms):
        if key in keys or key in arms:
            return None
        t, opened, high, low, _ = candle
        px, kind = level["price"], level["type"]
        s = 1 if previous >= px else -1
        if kind in cfg.CLUSTER_TYPES and level["side"] != ("support" if s > 0 else "resistance"):
            return None
        lower, upper = px * (1 - cfg.APPROACH), px * (1 + cfg.APPROACH)
        if high < lower or low > upper:
            return None
        ref = opened if lower <= opened <= upper else px * (1 + s * cfg.APPROACH)
        return Episode(
            f"{key}:{t}", None, level["coin"], kind, level["scope"],
            bucket_label(kind, level["coin"], level["usd"]), px,
            level["far"] if kind in cfg.SWEEP_TYPES else None, ref, t, (t - snap_t) / 1000,
            key, s, ref, t + cfg.EPISODE_MS,
        )

    @staticmethod
    def _placebo(real, idx, px, far):
        return Episode(
            f"{real.id}:p{idx + 1}", real.id, real.coin, real.type, real.scope, real.bucket,
            px, far, real.ref_px, real.open_ms, real.snapshot_age_s, real.key, real.s,
            real.ref_px, real.ends_ms,
        )
