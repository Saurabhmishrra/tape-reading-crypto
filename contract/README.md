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
| `coins.<coin>.map` | Optional liquidation / positioning map (below); older writers omit it |

Map (`coins.<coin>.map`, optional; when present every key is required and none may be added). Bin `i` covers
`[p0 + i*bin, p0 + (i+1)*bin)`; all arrays have length `n`, whole-dollar non-negative ints:

| Field | Meaning |
|---|---|
| `bin` | Bin width in price units (same as the cluster bin: BTC 25, ETH 2) |
| `p0` | Low edge of bin 0, a multiple of `bin` |
| `n` | Number of bins |
| `range` | Bins span snapshot price x (1 +/- range), widened to whole bins |
| `long_liq`, `short_liq` | Notional (position size x snapshot price) by liquidation price; longs only below price, shorts only above |
| `long_stop`, `short_stop` | Stop-trigger notional that closes longs (below price) / shorts (above) |
| `long_tp`, `short_tp` | Take-profit trigger notional that closes longs (above price) / shorts (below) |
| `long_entry`, `short_entry` | Open notional by entry price |
| `skew.long_usd`, `skew.short_usd` | Notional of all tracked positions in the coin (not only in range) |
| `skew.long_upnl_usd`, `skew.short_upnl_usd` | Summed unrealised PnL, `(price - entry) x size`; may be negative |
| `skew.long_in_profit_usd`, `skew.short_in_profit_usd` | Notional of positions whose unrealised PnL is above zero |
| `skew.long_wallets`, `skew.short_wallets` | Wallets holding a long / short in the coin |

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
| `confirmed` | Live and device rows use nonoverlapping real and placebo windows that fit inside a six-hour block. The newest 30% of those blocks are held out, with a six-hour embargo on the discovery side. The holdout is aggregated into UTC days, excluding the partial first day. At least five days must pass a directional t-test with 3× variance inflation and Holm correction across exploratory rows. The historical reference keeps its original rule. Shared Python and TypeScript vectors cover both decisions. |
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

## Publication bundle

`bundle.json` is published after a complete successful run. Its envelope contains `version: 1`, `run_ms`, `meta`, `levels`, and `scorecard`. The run ID is the metadata start time and scorecard generation time. Levels must have been generated between start and end. The previous bundle survives an incomplete run.

### Episode scoring revisions

The grader prefixes current episode IDs with `v2:`. A control uses the same prefix as its parent. Treat the rest of each ID as opaque. The live scorecard and recent-episode list use only these rows. Previous exports retain their original IDs and labels until expiry. The change preserves the version 1 row schema. Reference and on-device episodes keep their own conventions.

The 15-minute snapshot-age limit applies to `liq_cluster`, `stop_cluster`, `tp_cluster` and `forced_flow` at approach. The approach minute does not contribute to the reversal calculation. A reversal needs an ordered pair of observations. The open and previous tracked extreme precede the current high and low, and the close follows both extremes. A first touch inferred only from the current high or low requires a qualifying close or a subsequent observation before a hold can be awarded.
