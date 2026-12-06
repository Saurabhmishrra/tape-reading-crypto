# Tape reading-Crypto

A BTC/ETH liquidity map that checks whether its plotted levels hold more or less often than matched random levels.

## Market data

The browser reads public books and trades from Binance perps and spot, Bybit, OKX, Coinbase Exchange, and Hyperliquid. The heatmap starts collecting when the tab opens. A price-aligned profile shows current depth across connected books. The order book shows the nearest bids and asks from a selected venue, and Time & Sales shows recent prints across connected venues. Use the controls above the chart to change the time window, switch depth colors, or toggle overlays. Open the research drawer below the chart for Flow, Replay, Study, Lab, Venues, and Notes. Binance perp provides the one-minute candles. The Venues tab shows spread, observed depth and market-impact estimates.

## Grading

The grader uses closed Hyperliquid candles. It starts an episode when price comes within 0.3% of a published level, and starts three placebos at comparable distances. The Lab compares their outcomes over the last 28 days. Directional findings stay exploratory until the newest 30% of six-hour blocks pass a held-out sign test. Confirmation uses nonoverlapping outcome windows and Holm correction across the current scorecard. The historical reference keeps its original grading rule. The browser grades order-book walls separately and keeps those episodes on the device. The Notes tab gives the dates and limitations of the historical reference sample.

## Order-flow research

- **Flow** separates Binance spot and Coinbase from the four perpetual venues. It shows rolling taker buy and sell notional, session CVD, a price-by-price trade footprint, changes in observed resting bid and ask size, and public open interest and funding. Removed resting size can include fills. Coinbase's USD prices and USDT-quoted prices keep their native units. Basis is shown against the active reference book.
- **Replay** records accepted events and native book checkpoints in browser storage, but only after you press Record. Nothing is recorded before that, and recording stops on its own after 10 minutes with the tab hidden. The page states how many minutes it actually holds. It also marks late and duplicate events, sequence discontinuities when the feed exposes them, and reconnects. Replay follows receive order and can export the capture window and complete observable book state. Raw capture rolls at 192 MiB. The public feeds can publish aggregated trades and depth snapshots.
- **Study** tracks trades at the best quote after repeated displayed size additions. It compares 1s, 5s, and 30s absorption markouts against matched hits and a best-quote imbalance baseline. Markouts are mid-price moves in bps, positive when the price moves against the side that hit the book; there are no simulated orders. Study observations roll at 48 MiB or 14 days. Results stay exploratory until purged held-out evidence passes correction across the nine comparisons.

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
