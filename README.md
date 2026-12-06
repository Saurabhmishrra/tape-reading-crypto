# Tape reading-Crypto

A BTC/ETH liquidity map that checks whether its plotted levels hold more or less often than matched random levels.

## Market data

The browser reads public books and trades from Binance perps and spot, Bybit, OKX, Coinbase Exchange, and Hyperliquid. The heatmap starts collecting when the tab opens. A price-aligned profile shows current depth across connected books. The order book shows the nearest bids and asks from a selected venue, and Time & Sales shows recent prints across connected venues. Use the controls above the chart to change the time window, switch depth colors, or toggle overlays. Open the Lab, Venues, and Notes in the research drawer below the chart. Binance perp provides the one-minute candles. The Venues tab shows spread, observed depth and market-impact estimates.

## Grading

The grader uses closed Hyperliquid candles. It starts an episode when price comes within 0.3% of a published level, and starts three placebos at comparable distances. The Lab compares their outcomes over the last 28 days. It uses a six-hour block bootstrap and requires agreement from the newest 30% of blocks for a confirmed verdict. The browser grades order-book walls separately and keeps those episodes on the device. The Notes tab gives the dates and limitations of the historical reference sample.

## Run locally

Use Node 22 and Python 3.11.

```sh
npm ci --prefix web
npm --prefix web run dev
```

Open the Vite URL ending in `/tape-reading-crypto/`. Append `?demo=1` for a simulated market. You can point the browser at a different grader data directory with `VITE_DATA_BASE` when building or starting Vite.

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r grader/requirements.txt
.venv/bin/python -m unittest discover -s grader/tests -t .
npm --prefix web test -- --run
npm --prefix web run build
```

To generate grader files locally with public market data, run `.venv/bin/python -m grader.run --data-dir data --backfill-days 3`. The GitHub Actions workflow writes to the `data` branch every 15 minutes once the repository is public and the workflow is active. GitHub may disable an inactive schedule. Re-enable it with `gh workflow enable grade.yml`.

Designed and specified by @Saurabhmishrra · built with Claude.

Market data, not trade advice.

[MIT License](LICENSE)
