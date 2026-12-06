# M0 findings: runner check

Run: GitHub Actions `runner-check` (ubuntu-latest, run 47665160489, 2026-12-06), private repo.

| endpoint | HTTP status / result | ms |
|---|---|---|
| hyperliquid info metaAndAssetCtxs | 200 | 266 |
| hyperliquid candleSnapshot BTC 1m | 200 | 226 |
| hyperliquid leaderboard (first 256 KB) | 200 | 123 |
| hyperliquid ws trades BTC (10 s) | ok, 200 trades in 10 s | 10495 |
| coinbase BTC-USD ticker | 200 | 61 |
| coinbase BTC-USD book level 2 | 200 | 62 |
| binance fapi premiumIndex | HTTP 451 | 143 |
| binance api ticker/price | HTTP 451 | 177 |
| binance data-api.binance.vision ticker/price | 200 | 590 |
| bybit v5 tickers linear BTCUSDT | HTTP 403 | 174 |
| okx ticker BTC-USDT-SWAP | 200 | 237 |

Conclusions:
- All Hyperliquid probes (REST, leaderboard, websocket) pass from the runner. No server needed.
- Binance fapi and api are geo-blocked (451) and Bybit returns 403 from the runner, as expected.
  data-api.binance.vision (spot), Coinbase and OKX work.

Local (India) run: all 200, websocket 167 trades in 10 s.

## Expected episodes per week

Real episodes in tape_reader's reference sample (BTC and ETH, closed episodes; whale_vwap dropped). Source: `python -m grader.reference --db reference/tape_reader_alerts_20261206.db --out web/public/reference.json --rates`.

Span 11.4 days (3896 real episodes).

| coin | type | scope | real episodes | per week |
|---|---|---|---:|---:|
| BTC | forced_flow | everyone | 378 | 232.4 |
| BTC | forced_flow | pnl | 136 | 83.6 |
| BTC | liq_cluster | — | 148 | 91.0 |
| BTC | pivot | — | 130 | 79.9 |
| BTC | stop_cluster | everyone | 272 | 167.3 |
| BTC | stop_cluster | pnl | 145 | 89.2 |
| BTC | stop_pool | — | 57 | 35.0 |
| BTC | tp_cluster | everyone | 61 | 37.5 |
| BTC | tp_cluster | pnl | 34 | 20.9 |
| BTC | wall | — | 598 | 367.7 |
| ETH | forced_flow | everyone | 236 | 145.1 |
| ETH | forced_flow | pnl | 82 | 50.4 |
| ETH | liq_cluster | — | 59 | 36.3 |
| ETH | pivot | — | 168 | 103.3 |
| ETH | stop_cluster | everyone | 221 | 135.9 |
| ETH | stop_cluster | pnl | 81 | 49.8 |
| ETH | stop_pool | — | 56 | 34.4 |
| ETH | tp_cluster | everyone | 44 | 27.1 |
| ETH | tp_cluster | pnl | 30 | 18.4 |
| ETH | wall | — | 960 | 590.3 |

## Live grader smoke run

6 Dec 2026 IST. A four-minute budget with a three-day Hyperliquid backfill finished in 115 seconds.
It processed 8,640 closed BTC and ETH candles, closed 205 real episodes, and wrote 18 scorecard rows.
The budget reached 182 position polls and 4 trigger-order polls. Coverage was 9.9% for BTC and
11.1% for ETH. The snapshot contained 23 BTC and 22 ETH pivot, round and stop-pool levels.
No clusters cleared the published thresholds during this short run. The run reported zero time gaps
and zero errors.
