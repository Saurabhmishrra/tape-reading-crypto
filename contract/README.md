# Data contract

JSON shapes exchanged by the grader (writer) and the site (reader). Fixtures in `contract/fixtures/` hold one valid
example of each; `grader/contract.py` validates them (strict: required keys, types, enums, no extra keys).
All timestamps are UTC milliseconds. Coins: `BTC`, `ETH`. `version` is always `1`.

## levels_latest.json

Top level: `version`, `generated_ms` (file written), `snapshot_ms` (positions snapshot the levels come from), `coins`.

| Field | Meaning |
|---|---|
| `coins.<BTC\|ETH>.price` | Price at snapshot time |
| `coins.<coin>.coverage.map_usd` | USD notional of positions in the map |
| `coins.<coin>.coverage.oi_usd` | Open interest in USD for the coin |
| `coins.<coin>.coverage.share` | `map_usd / oi_usd` |
| `coins.<coin>.levels` | List of Level |

Level:

| Field | Meaning |
|---|---|
| `id` | `{coin}:{type}:{scope or -}:{key}` |
| `coin`, `type` | Coin; one of liq_cluster, stop_cluster, forced_flow, tp_cluster, stop_pool, pivot, round, wall |
| `scope` | `everyone`, `pnl` or `null` |
| `side` | `support` if the level's edge is below the snapshot price, else `resistance` |
| `price` | Level price (near edge for clusters) |
| `lo`, `hi` | Band edges of the level |
| `far` | Far edge for types that can be swept, else `null` |
| `usd` | Notional behind the level, `null` for pivots, pools, rounds |
| `name` | Label such as `PDH` or `R1`, else `null` |
| `source` | `hyperliquid` |

## scorecard.json

Top level: `version`, `source` (`grader`, `tape_reader` or `device`), `generated_ms`, `window` (`from_ms`, `to_ms`, `days`), `rows`.

| Row field | Meaning |
|---|---|
| `coin`, `type` | Group keys |
| `scope` | `everyone`, `pnl` or `null` (type has no scope). Never pooled: scope is a key, only `side` and `bucket` pool |
| `side` | `support`, `resistance`, `*` (pooled) |
| `bucket` | Size bucket label (`<25M`, `25-50M`, `50M+`, `all` for unbucketed types), `*` pooled |
| `n` | Real/placebo pairs |
| `blocks` | 6-hour blocks the pairs fall in |
| `held_real`, `held_placebo` | Held rate of real episodes; mean held rate of their placebos |
| `d_held` | `held_real - held_placebo` |
| `ci` | Block-bootstrap 95% interval of the difference, `null` when too few blocks |
| `holdout_mean` | Mean difference on the newest 30% of blocks, or `null` |
| `verdict` | `beats`, `worse`, `not_confirmed`, `unclear`, `too_few` |
| `exploratory` | Optional (grader and device rows only). True when `n >= 20`, there are at least 10 blocks, and the bootstrap interval of the oldest 70% of blocks (discovery) excludes 0 |
| `confirmed` | Grader and device rows (rulings R16, R18): an exploratory row is confirmed when its newest 30% of blocks (held out, at least 5 of them) pass a one-sided one-sample Student t-test on the per-block mean differences, in the direction of the discovery interval, with Holm correction at 0.05 across the exploratory rows only. The site uses a live or device row only when confirmed, otherwise it falls back to the reference row. Reference (`tape_reader`) rows keep the original rule: `n >= 20` with a `beats` or `worse` verdict. Held-out block means with zero variance never confirm (p = 1). Shared vectors: `fixtures/confirmation_vectors.json`, `fixtures/t_sf_vectors.json`. Python and TypeScript share the rule and the data but not the RNG stream (the discovery bootstrap uses `random.Random(1)` in Python and `mulberry32(1)` in TypeScript), so `exploratory` flags can differ on borderline rows; the noise cases therefore assert `confirmed` and an `expected_exploratory_count_range`, not per-row `exploratory` |
| `swept_real`, `swept_placebo` | Share swept (far-edge types), else `null` |
| `rev15_median_bps`, `rev60_median_bps` | Median move back 15 and 60 min after a sweep, else `null` |
| `pulled_share` | Share of wall episodes pulled before touch, else `null` |

Row set per (coin, type, scope): the pooled row (`side` `*`, `bucket` `*`), a row per side (`bucket` `*`), and for
types with size buckets a row per bucket (`side` `*`) and per side and bucket. Types without buckets (pivot,
stop_pool, round) have only the pooled and per-side rows.

## meta.json

| Field | Meaning |
|---|---|
| `run_started_ms`, `run_ended_ms` | Grader run window |
| `watermark_ms` | Last candle minute processed |
| `wallets_known`, `wallets_polled`, `orders_polled` | Registry size and what this run reached |
| `weight_used` | API request weight spent |
| `coverage` | `{BTC, ETH}` map share of open interest |
| `candles_processed` | Candles graded this run |
| `episodes_open`, `episodes_closed` | Episode counts after the run |
| `gaps` | List of `{from_ms, to_ms}` stretches not graded (beyond candle reach) |
| `errors` | Error messages from the run: `discover: <type>: <msg>` when the trade feed dropped, `hyperliquid meta unavailable: ...` / `hyperliquid candles unavailable: ...` when an API call failed |

When `meta_ctxs()` or `candles()` fails the run writes only `meta.json` (with the error) and publishes no levels, scorecard or state.

## Episode row (episodes/YYYY-MM-DD.jsonl.gz)

| Field | Meaning |
|---|---|
| `id` | Unique episode id |
| `parent_id` | Real episode id for a placebo, else `null` |
| `placebo` | True for placebos |
| `coin`, `type`, `scope`, `side`, `bucket` | As in Level and scorecard (`scope` null if none) |
| `level`, `far` | Level price and far edge (or `null`) |
| `ref_px` | Reference price the episode opened from |
| `open_ms`, `close_ms` | Episode window |
| `label` | `held`, `front_run_hold`, `broken`, `swept`, `pulled`, `none` |
| `touched` | Price came within 5 bps of the level |
| `swept_ms` | Time of sweep, or `null` |
| `rev15_bps`, `rev60_bps` | Move back 15 and 60 min after a sweep, or `null` |
| `mfe15_bps`, `mae15_bps`, `mfe60_bps`, `mae60_bps` | Best and worst excursion at 15 and 60 min |
| `snapshot_age_s` | Age of the level snapshot at open, or `null` |
| `status` | `closed` or `stale` |

## Size buckets

Edges in USD per coin and type (tape_reader `episodes.buckets`), labelled `<b0M`, `b0-b1M`, `b1M+`:
wall BTC 25/50, ETH 10/25; liq_cluster and forced_flow BTC 40/80, ETH 16/40; stop_cluster and tp_cluster BTC 20/40, ETH 8/16.
Other types use `all`.
