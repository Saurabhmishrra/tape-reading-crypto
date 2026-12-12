# Adapted from tape_reader/episodes.py
"""Point-in-time level experiments on closed one-minute candles."""

from dataclasses import asdict, dataclass, field
from math import log, log1p
import random

from . import config as cfg
from .behaviour import HORIZONS
from .contract import bucket_label

Candle = tuple[int, float, float, float, float]
# Prefixes preserve opaque export IDs and distinguish the old same-candle scoring rule.
RULE_PREFIX = "v2:"


def current_rows(rows):
    """Keep legacy episodes in the archive without pooling incompatible rules in live grades."""
    return [r for r in rows if r["id"].startswith(RULE_PREFIX)]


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


def verified_path(candle, ticks):
    """A partial minute, out-of-order feed or conflicting same-time prices cannot resolve order."""
    if not ticks or len(ticks) < 2:
        return None
    t, opened, high, low, close = candle
    if ticks[0][1] != opened or ticks[-1][1] != close:
        return None
    values = []
    last = t - 1
    for at, px in ticks:
        if not t <= at < t + cfg.MINUTE_MS or at < last or (at == last and px != values[-1]):
            return None
        if not values or px != values[-1]:
            values.append(px)
        last = at
    return values if max(values) == high and min(values) == low else None


def advance_moves(state, t, high, low, side):
    if not state or t <= state["at"]:
        return
    minute = (t - state["at"]) // cfg.MINUTE_MS
    if minute > max(HORIZONS):
        return
    px = state["px"]
    up, down = (high - px) * 10000 / px, (px - low) * 10000 / px
    good, bad = (up, down) if side > 0 else (down, up)
    state["best"] = max(state["best"], good)
    state["worst"] = max(state["worst"], bad)
    if minute in HORIZONS:
        state["moves"][str(minute)] = [round(state["best"], 3), round(state["worst"], 3)]


def anchor(t, close):
    return dict(at=t, px=close, best=0., worst=0., moves={})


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

    ambiguous: bool = False
    ordered: bool = False
    first_touch_ms: int | None = None
    outcome: dict = field(default_factory=dict)
    recovery: dict = field(default_factory=dict)
    reclaim: bool | None = None
    measured: bool = True

    def advance(self, candle: Candle, path=None):
        t, opened, high, low, close = candle
        prior = self.label
        if t <= self.open_ms + cfg.EPISODE_MS and prior is None:
            near, away = (low, high) if self.s > 0 else (high, low)
            if path:
                self.ordered = True
                # Replay only until the first decisive price. The candle updates excursions once.
                closest, touched = self.closest, self.touched
                for px in path:
                    if self.s * (px - closest) < 0:
                        closest = px
                    touched |= self._touches(px)
                    if self._through(px):
                        self.label = "swept" if self.far is not None else "broken"
                        break
                    if self._reversed(closest, px):
                        self.label = "held" if touched else "front_run_hold"
                        break
            else:
                anchor_px = min(opened, self.closest) if self.s > 0 else max(opened, self.closest)
                known = self._reversed(self.closest, opened) or self._through(opened)
                if not known and self._reversed(near, away):
                    # Could the favourable extreme have arrived before the adverse one?
                    if self._through(near):
                        self.ambiguous |= self._reversed(anchor_px, away)
                    else:
                        early_possible = self._reversed(anchor_px, away)
                        unknown_touch_order = (early_possible and not self.touched and
                                               not self._touches(opened) and self._touches(near))
                        self.ambiguous |= unknown_touch_order or (
                            not early_possible and not self._reversed(near, close))
        self._advance_bar(candle, bool(path))
        if self.touched and self.first_touch_ms is None:
            self.first_touch_ms = t
        if prior is None and self.label:
            self.outcome = anchor(t, close)
        if self.outcome and self.label in ("broken", "swept") and self.reclaim is None:
            elapsed = (t - self.outcome["at"]) // cfg.MINUTE_MS
            if 1 <= elapsed <= 5 and self.s * (close - self.level) > 0:
                self.reclaim = True
                self.recovery = anchor(t, close)
            elif elapsed >= 5:
                self.reclaim = False
        advance_moves(self.outcome, t, high, low, self.s)
        advance_moves(self.recovery, t, high, low, self.s)

    def _through(self, px):
        if self.far is not None:
            return self.s * (px - self.far) <= 0
        return self.s * (px - self.level) <= -self.level * cfg.BREAK + 1e-12

    def _advance_bar(self, candle: Candle, ordered=False):
        t, opened, high, low, close = candle
        near, away = (low, high) if self.s > 0 else (high, low)
        if t <= self.open_ms + cfg.EPISODE_MS:
            adverse = self.s * (self.ref_px - near) / self.ref_px * 10_000
            favorable = self.s * (away - self.ref_px) / self.ref_px * 10_000
            self.mfe60_bps = max(self.mfe60_bps, favorable)
            self.mae60_bps = max(self.mae60_bps, adverse)
            if t <= self.open_ms + cfg.CHECKPOINT_MS:
                self.mfe15_bps, self.mae15_bps = self.mfe60_bps, self.mae60_bps

            # Only the open precedes both extremes. The close follows both. Never infer
            # low -> high (or high -> low for resistance) from the order of OHLC fields.
            at_open = min(self.closest, opened) if self.s > 0 else max(self.closest, opened)
            touched_at_open = self.touched or self._touches(opened)
            if not ordered and self.label is None and self._reversed(self.closest, opened):
                self.label = "held" if self.touched else "front_run_hold"
            if self.s * (near - self.closest) < 0:
                self.closest = near
            self.touched |= self._touches(near)
            if self.swept_ms is None and self.far is not None and self.s * (near - self.far) <= 0:
                self.swept_ms, self.swept_extreme = t, near
                self.ends_ms = t + cfg.EPISODE_MS
                self.label = self.label or "swept"
            if not ordered and self.label is None:
                if self.far is None and self.s * (near - self.level) <= -self.level * cfg.BREAK + 1e-12:
                    self.label = "broken"
                elif self._reversed(self.closest, close) or (
                    self.touched == touched_at_open and self._reversed(at_open, away)
                ):
                    self.label = "held" if self.touched else "front_run_hold"

        if self.swept_ms is not None:
            # On the sweep candle the opposite extreme could predate the sweep itself.
            if t > self.swept_ms or self.s * (opened - self.far) <= 0:
                anchor = min(self.swept_extreme, opened) if self.s > 0 else max(self.swept_extreme, opened)
                if t == self.swept_ms:
                    anchor = opened
                self.best_reversal = max(self.best_reversal, self.s * 10_000 * (away - anchor) / anchor)
            if self.s * (near - self.swept_extreme) < 0:
                self.swept_extreme = near
            factor = self.s * 10_000 / self.swept_extreme
            self.best_reversal = max(self.best_reversal, factor * (close - self.swept_extreme))
            elapsed = t - self.swept_ms
            if elapsed == cfg.CHECKPOINT_MS:
                self.rev15_bps = factor * (close - self.swept_extreme)
            if elapsed == cfg.EPISODE_MS:
                self.rev60_bps = factor * (close - self.swept_extreme)

    def _touches(self, px):
        return self.s * (px - self.level) <= self.level * cfg.TOUCH + 1e-12

    def _reversed(self, anchor, px):
        return self.s * (px - anchor) >= anchor * cfg.REVERSE - 1e-12

    def row(self, close_ms, status="closed"):
        row = {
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
        if self.measured:
            row["reaction"] = {
                "touch_ms": self.first_touch_ms, "outcome_ms": self.outcome.get("at"),
                "elapsed": (self.outcome["at"] - self.open_ms) // cfg.MINUTE_MS if self.outcome else None,
                "ambiguous": self.ambiguous, "ordered": self.ordered, "reclaim": self.reclaim,
                "reclaim_min": (self.recovery["at"] - self.outcome["at"]) // cfg.MINUTE_MS if self.recovery else None,
                "moves": self.outcome.get("moves", {}), "recovery_moves": self.recovery.get("moves", {}),
            }
        return row


class EpisodeBook:
    def __init__(self, state=None):
        state = state or {}
        self.active = [Episode(**{"measured": False, **row}) for row in state.get("active", [])]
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

    def process(self, coin: str, candles: list[Candle], snapshots: list[dict], paths=None):
        other = [e for e in self.active if e.coin != coin]
        active = [e for e in self.active if e.coin == coin]
        # An in-flight legacy episode may already have an ambiguous terminal label.
        # Archive it as stale rather than completing it under a different rule.
        closed = [e.row(self.last_t.get(coin, e.open_ms), "stale") for e in active
                  if not e.id.startswith(RULE_PREFIX)]
        active = [e for e in active if e.id.startswith(RULE_PREFIX)]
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
            path = verified_path(candle, paths.get(t)) if paths else None
            remaining = []
            for ep in active:
                ep.advance(candle, path)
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
        if kind in cfg.CLUSTER_TYPES:
            if t - snap_t > cfg.CLUSTER_MAX_AGE_MS or level["side"] != ("support" if s > 0 else "resistance"):
                return None
        # A gap through the level cannot establish an approach from the previous side.
        if s * (opened - px) < 0:
            return None
        lower, upper = px * (1 - cfg.APPROACH), px * (1 + cfg.APPROACH)
        if high < lower or low > upper:
            return None
        ref = opened if lower <= opened <= upper else px * (1 + s * cfg.APPROACH)
        return Episode(
            f"{RULE_PREFIX}{key}:{t}", None, level["coin"], kind, level["scope"],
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
