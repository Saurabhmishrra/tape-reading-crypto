"""Data contract shared by the grader and the site (stdlib only).

validate(kind, obj) returns a list of error strings; empty means valid.
bucket_label(type, coin, usd) returns the size-bucket label for an episode.
"""

COINS = ("BTC", "ETH")
LEVEL_TYPES = ("liq_cluster", "stop_cluster", "forced_flow", "tp_cluster",
               "stop_pool", "pivot", "round", "wall")
SIDES = ("support", "resistance")
LABELS = ("held", "front_run_hold", "broken", "swept", "pulled", "none")
VERDICTS = ("beats", "worse", "not_confirmed", "unclear", "too_few")

# Size buckets in USD, from tape_reader config episodes.buckets: (b0, b1).
BUCKETS = {
    ("wall", "BTC"): (25e6, 50e6),
    ("wall", "ETH"): (10e6, 25e6),
    ("liq_cluster", "BTC"): (40e6, 80e6),
    ("liq_cluster", "ETH"): (16e6, 40e6),
    ("stop_cluster", "BTC"): (20e6, 40e6),
    ("stop_cluster", "ETH"): (8e6, 16e6),
    ("tp_cluster", "BTC"): (20e6, 40e6),
    ("tp_cluster", "ETH"): (8e6, 16e6),
    ("forced_flow", "BTC"): (40e6, 80e6),
    ("forced_flow", "ETH"): (16e6, 40e6),
}


def bucket_label(type, coin, usd):
    """`<{b0}M`, `{b0}-{b1}M`, `{b1}M+`; `all` for unbucketed types or no size."""
    edges = BUCKETS.get((type, coin))
    if edges is None or usd is None:
        return "all"
    b0, b1 = ("%g" % (e / 1e6) for e in edges)
    if usd < edges[0]:
        return "<%sM" % b0
    if usd < edges[1]:
        return "%s-%sM" % (b0, b1)
    return "%sM+" % b1


# ---- field checkers: each takes a value, returns True if acceptable ----

def _int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _str(v):
    return isinstance(v, str)


def _bool(v):
    return isinstance(v, bool)


def _enum(*vals):
    return lambda v: isinstance(v, str) and v in vals


def _null(f):
    return lambda v: v is None or f(v)


def _version(v):
    return _int(v) and v == 1


def _ci(v):
    return isinstance(v, list) and len(v) == 2 and all(_num(x) for x in v)


def _list_of(f):
    return lambda v: isinstance(v, list) and all(f(x) for x in v)


def _gap(v):
    return isinstance(v, dict) and set(v) == {"from_ms", "to_ms"} and _int(v["from_ms"]) and _int(v["to_ms"])


_COIN = _enum(*COINS)
_TYPE = _enum(*LEVEL_TYPES)

LEVEL = {
    "id": _str, "coin": _COIN, "type": _TYPE,
    "scope": _null(_enum("everyone", "pnl")),
    "side": _enum(*SIDES), "price": _num, "lo": _num, "hi": _num,
    "far": _null(_num), "usd": _null(_num), "name": _null(_str),
    "source": _enum("hyperliquid"),
}

ROW = {
    "coin": _COIN, "type": _TYPE,
    "scope": _null(_enum("everyone", "pnl")),  # never pooled
    "side": _enum("support", "resistance", "*"),
    "bucket": _str, "n": _int, "blocks": _int,
    "held_real": _num, "held_placebo": _num, "d_held": _num,
    "ci": _null(_ci), "holdout_mean": _null(_num),
    "verdict": _enum(*VERDICTS), "confirmed": _bool,
    "swept_real": _null(_num), "swept_placebo": _null(_num),
    "rev15_median_bps": _null(_num), "rev60_median_bps": _null(_num),
    "pulled_share": _null(_num),
}

META = {
    "version": _version, "run_started_ms": _int, "run_ended_ms": _int,
    "watermark_ms": _int, "wallets_known": _int, "wallets_polled": _int,
    "orders_polled": _int, "weight_used": _num,
    "coverage": ("dict", {"BTC": _num, "ETH": _num}),
    "candles_processed": _int, "episodes_open": _int, "episodes_closed": _int,
    "gaps": _list_of(_gap), "errors": _list_of(_str),
}

EPISODE = {
    "id": _str, "parent_id": _null(_str), "placebo": _bool, "coin": _COIN,
    "type": _TYPE, "scope": _null(_enum("everyone", "pnl")),
    "side": _enum(*SIDES), "bucket": _str, "level": _num, "far": _null(_num),
    "ref_px": _num, "open_ms": _int, "close_ms": _int,
    "label": _enum(*LABELS), "touched": _bool, "swept_ms": _null(_int),
    "rev15_bps": _null(_num), "rev60_bps": _null(_num),
    "mfe15_bps": _num, "mae15_bps": _num, "mfe60_bps": _num, "mae60_bps": _num,
    "snapshot_age_s": _null(_num), "status": _enum("closed", "stale"),
}


def _moves(v):
    return isinstance(v, dict) and all(k in ("1", "5", "15") and isinstance(pair, list) and len(pair) == 2
                                       and all(_num(x) and x >= 0 for x in pair) for k, pair in v.items())


REACTION = {"touch_ms": _null(_int), "outcome_ms": _null(_int), "elapsed": _null(_int),
            "ambiguous": _bool, "ordered": _bool, "reclaim": _null(_bool), "reclaim_min": _null(_int),
            "moves": _moves, "recovery_moves": _moves}


def _check_dict(obj, spec, path, errs):
    """Strict: every key in spec required, no extra keys, each value checked."""
    if not isinstance(obj, dict):
        errs.append("%s: expected object" % (path or "root"))
        return
    for key, check in spec.items():
        where = "%s.%s" % (path, key) if path else key
        if key not in obj:
            errs.append("%s: missing required key '%s'" % (where, key))
            continue
        if isinstance(check, tuple):  # nested dict spec
            _check_dict(obj[key], check[1], where, errs)
        elif not check(obj[key]):
            errs.append("%s: invalid value %r" % (where, obj[key]))
    for key in obj:
        if key not in spec:
            errs.append("%s.%s: unexpected key" % (path, key) if path else "%s: unexpected key" % key)


def _check_level(lv, path, coin, errs):
    n = len(errs)
    _check_dict(lv, LEVEL, path, errs)
    if len(errs) == n:
        if lv["coin"] != coin:
            errs.append("%s.coin: %r does not match parent coin %s" % (path, lv["coin"], coin))
        prefix = "%s:%s:" % (lv["coin"], lv["type"])
        if not lv["id"].startswith(prefix):
            errs.append("%s.id: %r must start with '%s'" % (path, lv["id"], prefix))


_MAP_ARRAYS = ("long_liq", "short_liq", "long_stop", "short_stop", "long_tp", "short_tp",
               "long_entry", "short_entry")
_MAP_SKEW = ("long_usd", "short_usd", "long_upnl_usd", "short_upnl_usd",
             "long_in_profit_usd", "short_in_profit_usd", "long_wallets", "short_wallets")
_MAP_SIGNED = ("long_upnl_usd", "short_upnl_usd")


def _check_map(m, path, errs):
    spec = {"bin": _num, "p0": _num, "n": _int, "range": _num, "skew": lambda v: isinstance(v, dict)}
    spec.update({k: lambda v: isinstance(v, list) for k in _MAP_ARRAYS})
    start = len(errs)
    _check_dict(m, spec, path, errs)
    if len(errs) > start:
        return
    if m["bin"] <= 0 or m["n"] <= 0:
        errs.append("%s: bin and n must be positive" % path)
        return
    steps = m["p0"] / m["bin"]
    if abs(steps - round(steps)) > 1e-6:
        errs.append("%s.p0: %r is not a multiple of bin %r" % (path, m["p0"], m["bin"]))
    for key in _MAP_ARRAYS:
        arr = m[key]
        if len(arr) != m["n"]:
            errs.append("%s.%s: length %d != n %d" % (path, key, len(arr), m["n"]))
        elif not all(_int(x) and x >= 0 for x in arr):
            errs.append("%s.%s: must be non-negative integers" % (path, key))
    _check_dict(m["skew"], {k: _int for k in _MAP_SKEW}, path + ".skew", errs)
    for key in _MAP_SKEW:
        v = m["skew"].get(key)
        if _int(v) and v < 0 and key not in _MAP_SIGNED:
            errs.append("%s.skew.%s: must be non-negative" % (path, key))


def _validate_levels(obj, errs):
    _check_dict(obj, {"version": _version, "generated_ms": _int, "snapshot_ms": _int,
                      "coins": lambda v: isinstance(v, dict)}, "", errs)
    coins = obj.get("coins") if isinstance(obj, dict) else None
    if not isinstance(coins, dict):
        return  # missing or non-object already reported above
    for c in coins:
        if c not in COINS:
            errs.append("coins.%s: unexpected coin" % c)
    for c in COINS:
        if c not in coins:
            errs.append("coins.%s: missing required key '%s'" % (c, c))
            continue
        blk = coins[c]
        path = "coins.%s" % c
        # `map` is optional: older writers omit it.
        _check_dict({k: v for k, v in blk.items() if k != "map"} if isinstance(blk, dict) else blk,
                    {"price": _num,
                     "coverage": ("dict", {"map_usd": _num, "oi_usd": _num, "share": _num}),
                     "levels": lambda v: isinstance(v, list)}, path, errs)
        if isinstance(blk, dict) and "map" in blk:
            _check_map(blk["map"], path + ".map", errs)
        if isinstance(blk, dict) and isinstance(blk.get("levels"), list):
            for i, lv in enumerate(blk["levels"]):
                _check_level(lv, "%s.levels[%d]" % (path, i), c, errs)


def _validate_scorecard(obj, errs):
    _check_dict(obj, {"version": _version, "source": _enum("grader", "tape_reader", "device"),
                      "generated_ms": _int,
                      "window": ("dict", {"from_ms": _int, "to_ms": _int, "days": _num}),
                      "rows": lambda v: isinstance(v, list)}, "", errs)
    if isinstance(obj, dict) and isinstance(obj.get("rows"), list):
        for i, row in enumerate(obj["rows"]):
            # `exploratory` is optional: the reference scorecard keeps its original rule and omits it.
            if isinstance(row, dict) and "exploratory" in row and not _bool(row["exploratory"]):
                errs.append("rows[%d].exploratory: invalid value %r" % (i, row["exploratory"]))
            _check_dict({k: v for k, v in row.items() if k != "exploratory"} if isinstance(row, dict) else row,
                        ROW, "rows[%d]" % i, errs)


def validate(kind, obj):
    errs = []
    if kind == "levels_latest":
        _validate_levels(obj, errs)
    elif kind == "scorecard":
        _validate_scorecard(obj, errs)
    elif kind == "meta":
        _check_dict(obj, META, "", errs)
    elif kind == "episode_row":
        spec = {**EPISODE, "reaction": ("dict", REACTION)} if isinstance(obj, dict) and "reaction" in obj else EPISODE
        _check_dict(obj, spec, "", errs)
    else:
        errs.append("unknown kind %r" % (kind,))
    return errs
