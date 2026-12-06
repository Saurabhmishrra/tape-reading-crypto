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
