# Tape reading

A live liquidity heatmap, trade tape and positioning dashboard for markets above $10M in tracked open interest. The BTC and ETH grader checks whether plotted levels hold more or less often than matched random levels.

## What the page shows

One screen, layout A. A top bar shows the coin switch, how many of the 12 venues are live, the pace of the tape against the usual rate for this hour, the IST clock and how old the grader files are. The map is a live liquidity heatmap with candles, large trades, liquidations and the graded levels drawn as lines. Below it, aligned panes show spot and perpetual volume delta and open interest. The right rail holds a book ladder with the levels placed in it, and the annotated tape. A drawer at the bottom opens the Lab, Flow, Study, Replay, Venues and Notes panels. Under 900 px the map, CVD, open interest and tape share one column. The wide venue table stays on desktop.

The Live selector filters new heat, tape events and the ladder together. Both also restores combined historical depth. Spot and Perp start from live data. Hover the book count to see contributors. Markets without a tracked spot listing disable Spot and label the missing CVD line. The candle venue, paired CVD lines, Hyperliquid overlays and local recording are independent. Range buttons set the visible interval up to 24 hours. The source label shows candle length. Actual history depends on the available venue and archive data.

Select a line or a ladder level to pin it in Lab. On a phone, use the chart or expand Nearest levels. Replay is offered only for a matching local capture with a usable book at the observation. The snapshot age belongs to the pinned observation. A wall uses its first seen time. The family grade and behaviour sample can differ because only new, complete groups carry first-reaction data.

The five-minute open-interest readout separates quantity at prior marks from repricing of current size. Inverse contracts with fixed USD face use a unit mark. Attribution requires a complete, unchanged contract basket and both endpoint decompositions. Older totals remain readable. The OI service adds a companion table on startup.

Click a populated bid or ask for an estimated queue snapshot. Each venue and price is separate. The highlighted slivers show the largest and second largest estimates per side, with gold marking second place. The queue groups inferred sizes at the selected price and shows the estimated USD ahead of each entry. Exchange order priority is unknown.

The demo loops its simulated tape, cumulative volume delta and open interest. Its data stays separate from live history. Missing live depth is requested again from the archive. A second with no surviving observation remains blank.

## The 12 venues

The browser reads public books and trades from six perpetual venues (Binance, Bybit, OKX, Bitget, Deribit, Hyperliquid) and six spot venues (Binance, Bybit, OKX, Coinbase, Kraken, Bitfinex). Four of them quote in USD: Coinbase, Kraken, Bitfinex and the Deribit perp. They are drawn at their own prices, a few bps off the USDT books, and marked USD in the Venues and Notes panels. The heatmap keeps the last 30 minutes of depth observed in this browser for each coin. When shared depth is configured, all catalog instruments restore up to 30 minutes of one-second books and 24 hours of one-minute averages. A line marks the beginning of recorded depth. Unobserved intervals stay blank. Candles and published levels load independently of this history. Hyperliquid uses rounded depth for the heatmap and native depth for quote quality, the ladder, and the study. Kraken verifies its top-ten checksum before applying a book to live features. The Venues panel shows spread, observed depth and market-impact estimates for each, and how much of Hyperliquid open interest the map's levels cover.

The Market dropdown ranks assets with more than $10M in combined one-sided open interest in the tracked perpetual contracts. It uses USDT perps on Binance, Bybit, OKX and Bitget, the Hyperliquid native perp universe, and USD and stablecoin perps on Deribit. The public `market-data` branch contains the last complete snapshot with its timestamp. The Mac publisher runs every 15 minutes while logged in and awake. Catalog snapshots set the list and ranking. The selector uses the active chart’s complete OI total, with one shared request per minute to /tape-oi/latest for all markets. It checks the contract basket, falls back to the catalog when needed and marks totals older than three minutes stale. Binance OI is requested at four starts per second once on that publisher, and other venues use shared market listings. Known token-lot contracts are grouped by underlying, with prices and quantities converted before book aggregation. New markets have live tape, books, heatmaps and on-device wall grades. The hosted level grader publishes BTC and ETH.

## Grading

The grader uses closed Hyperliquid candles. It starts an episode when price comes within 0.3% of a published level, and starts three placebos at comparable distances. The hold comparison includes reversals before a touch. A touch is a proximity test within 0.05% and does not imply a fill. Historical directional results stay neutral on the map and remain available in the Lab. The tape is a bounded display. The worker keeps 400 recent arrivals and sends older trades at or above the size filter in batches of up to 120. A sweep requires multiple same-side trades with directional price movement on one venue within 100 ms, subject to the existing volume thresholds. Volume totals are computed before the display limits. The Lab compares the outcomes over the last 28 days. Confirmation uses nonoverlapping real and placebo outcome windows. The newest 30% of eligible six-hour blocks are held out, with a six-hour gap before the split. At least five UTC days of held-out data must agree in a one-sided test with variance inflation for serial dependence and Holm correction across exploratory rows. The historical reference keeps its original confirmation rule, with two corrections made on 11 Dec 2026. First, tape_reader counted a liquidation or stop cluster that price was already inside as swept on its first trade, so those episodes and their placebos are left out, as the hosted grader already does. Second, a wall pulled before price arrived is left out of the hold comparison, because a placebo cannot be pulled; its share is shown separately. The browser uses the same pulled-wall rule. The browser grades order-book walls separately and keeps those episodes on the device. The Notes panel gives the venues, the dates and limits of the historical reference sample, and the ideas that did not survive testing.

### Live grading rules

The current grader uses episode IDs beginning with `v2:`. Archived rows remain available for their normal retention period. The live scorecard starts collecting fresh observations after the upgrade. Incomplete older episodes close as stale. Cached wallet levels and trigger orders from older versions must be observed again. The previous reference sample remains available in the Lab.

Only ordered price moves count. The open precedes both extremes, and the close follows them. A high and low from the same minute alone cannot prove a rebound. If no move is established, the grader waits for later candles within the same window. A gap opening through the level cannot start an approach.

The map only uses wallet positions and orders observed within the previous 15 minutes. Stop and take-profit estimates require an explicit reduce-only or position TP/SL flag and a matching position at classification and publication. Each order is capped at the current position size. The chart and grader expire wallet snapshots after 15 minutes. Coverage can fall between polls. The figures are estimates, and multiple orders can cover the same position.

### Level behaviour

The 28-day comparison requires a closed real episode and its three unique closed controls. Early reversals keep their label even if the level is touched later. A touch is within 5 bp or through. A 30 bp reversal after touch is a hold. A break is 10 bp through, or the far edge for sweep zones. A reclaim requires a close back across the level within the next five one-minute bars. Only breaks with five observed bars enter its denominator. It is a subset of breaks. Unresolved approaches remain visible.

The live grader can use ordered Hyperliquid prints when their open, high, low and close match the minute and timestamps agree. Partial or contradictory paths fall back to the candle rule. The Lab shows a conservative range that excludes or includes ambiguous outcomes. The Touch first view conditions separately on each side reaching the level before an early turn. The gap is descriptive. For 1, 5 and 15 minutes, excursions start at the confirming close and use subsequent observed bars. Positive MFE and MAE are magnitudes measured in the level defence direction.

## Order-flow research

- **Flow** separates spot venues from the perpetual venues. It shows rolling taker buy and sell notional, session CVD, a price-by-price trade footprint, changes in observed resting bid and ask size, and public open interest and funding. Removed resting size can include fills. USD-quoted and USDT-quoted prices keep their native units. Basis is shown against the active reference book.
- **Replay** records accepted events and native book checkpoints in browser storage after you press Record. Recording stops on its own after 10 minutes with the tab hidden. Each Record period creates a separate session. The page reports retained recording time, and says so when the buffer overflows or storage fails. It also marks late and duplicate events, sequence discontinuities when the feed exposes them, and reconnects. Replay follows receive order and can export the capture window and complete observable book state. Raw capture rolls at 192 MiB or two days when new data arrives. The public feeds can publish aggregated trades and depth snapshots.
- **Study** tracks trades at the best quote after repeated displayed size additions. It compares 1s, 5s, and 30s absorption markouts against matched hits and a best-quote imbalance baseline. Markouts are mid-price moves in bps, positive when the price moves against the side that hit the book; there are no simulated orders. Study observations roll at 48 MiB or 14 days. Results stay exploratory until purged held-out evidence passes correction across the nine comparisons.

### Offline touch study

The fixed BTC round-level experiment uses the first observed Hyperliquid print within 5 bp or through during the first touch minute. Use a BTC Replay JSONL export covering the minute start through at least 31 seconds after every touch, plus the corresponding grader episode day. Choose the exclusive evaluation boundary before collecting data and keep evaluation files separate.

```sh
python -m grader.tools.touch_study --before-ms "$HOLDOUT_START_MS" --episodes "$DAY_JSONL_GZ" "$CAPTURE_JSONL"
```

The study reports mean favourable and adverse excursions and simulated net basis points after 1, 5 and 30 seconds. It requires all four touches in the same capture, a continuous native book, and sufficient top-of-book size for 0.001 BTC. Buys use the ask and sells the bid. Assumptions are 250 ms latency, at most 500 ms waiting for a quote, 1 bp slippage and 5 bp fees per side. Results describe a selected sample. They do not estimate a fill probability. No orders are submitted. Missing, incomplete or old-format data can leave zero eligible observations.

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

To generate grader files locally with public market data, run `.venv/bin/python -m grader.run --data-dir data --backfill-days 3`. The scheduled GitHub Actions run targets every five minutes and budgets 210 seconds, with shorter wallet discovery. Manual refreshes use the same shorter run. Manual backfills have a 600-second budget. The site reads one versioned `bundle.json` and checks both publication time and the closed-candle watermark. The last full bundle remains available when a run fails. Check health independently using the base URL for the grade files.

The optional VPS grader grades BTC and ETH each minute using closed Hyperliquid candles. It carries forward the published episode and wallet state. A background tracker adds wallets seen in BTC and ETH prints of at least $1,000 and refreshes positions on a schedule: wallets with a liquidation price or trigger within 10% of price every 10 minutes, the largest 32 positions per market above or equal to $1M every 12 minutes when outside that tier, other holders hourly, flat wallets every 3 hours or soon after they trade again. After near and large positions, each registry sync prioritizes three new wallets, the most overdue other holder and the most overdue flat wallet to prevent a continuous backlog from blocking discovery. Only fresh positions are eligible for live order checks. Most orders become eligible after 30 minutes. Each eight-request cycle reserves one slot per market and two shared slots for large positions, eligible after 14 minutes. A further slot goes to the least recently checked holder. These are scheduling priorities, and the 15-minute expiry remains in force if a poll is delayed. The tracker can check four holders per minute. Once a bundle is published the grade client can spend spare weight on up to six additional checks. The live client reuses complete closed candles for up to an hour, re-reading the last ten minutes each run. Gaps invalidate the cache. Daily bars refresh on UTC rollover. Older candle revisions may take up to an hour to appear in level calculations. The Venues panel shows how many fresh holders were checked within 15 minutes and what fraction of tracked position value they represent. A successful lookup can find zero orders. These measures are separate from the map’s share of exchange open interest. The grade run and the tracker together stay under 450 request weight per minute, since the host shares Hyperliquid's per-IP limit with other services. Each minute's bundle also carries a per-price liquidation, stop, take-profit and entry map with the long/short skew of the tracked positions. The grader atomically switches to the new bundle only after validating it and checking that the candle watermark advanced. A failed cycle keeps the previous bundle and its episodes available. With `VITE_LIVE_GRADER_BASE` configured, the dashboard checks this feed every 15 seconds and consults the GitHub publication if the live candles fall more than two minutes behind or the request fails.

To run the service, seed a persistent directory with `a/state/`, `a/episodes/` and `a/bundle.json` from one checkout of the public data branch. Point a relative `current` symlink at `a` and give UID 65532 write access to the directory. Build from the repository root with `docker build -f grader/Dockerfile.live -t tape-grader .`, mount the directory at `/data`, and run the image behind an HTTPS proxy on internal port 8094. Use a restart policy and bound CPU and memory on a shared host. Only the public bundle and dated episode files are served.

The Mac backup checks the newest successful publication and candle watermark directly on the data branch. When either is seven minutes old, it runs the fast grader locally if a hosted attempt has stalled. Publication uses the same commit lease as GitHub Actions, so concurrent runs preserve the first successful update.

```sh
.venv/bin/python -m grader.health <grader-data-base>
```

Check the Actions history if publication falls behind. Scheduled runs can be delayed or dropped by GitHub Actions.

Designed and specified by @Saurabhmishrra · built with Claude.

Market data, not trade advice.

[MIT License](LICENSE)

### Shared depth and volume delta

Build with `npm --prefix web run depth:build` and run `node web/dist-depth/depthCollector.js` on Node.js 22.13 or later. The default listener is `127.0.0.1:8093`. Set `DEPTH_DIR` to a writable persistent directory. Without it the catalog uses a temporary database. `DEPTH_CATALOG` can override the market-data URL. A five-minute refresh retains the last good catalog on a failed read.

| DEPTH_MODE | Coverage | Storage |
| --- | --- | --- |
| all (default) | Both collectors in one process | Both formats below |
| core | BTC and ETH | Compressed depth segments and per-coin CVD files. Startup also reads legacy JSON. |
| catalog | All other eligible markets | A rolling SQLite database named `catalog.sqlite3` with compressed book rows and closed five-second CVD buckets. |

For smaller hosts leave the existing BTC and ETH service in place. Run the catalog separately with `web/catalog-compose.yml`, the built `dist-depth/` tree, `package.json` and a writable `catalog-data/` directory owned by UID 65532. The example uses the tape proxy network and caps the catalog at 180 MiB of RAM and 0.44 CPU cores. It keeps price and size pairs in sorted buffers to avoid a second copy of each order book. The catalog separates high-volume depth and trade connections and requests uncompressed WebSocket frames to reduce CPU and queueing latency at the cost of more inbound traffic. The server build bundles the WebSocket client. Measure memory, disk and exchange connection usage on the destination. Back up the core data before upgrading. Older collectors cannot read new compressed segments.

Route GET requests under `VITE_DEPTH_BASE` to the collector, stripping that prefix and preserving the query. With split services, send exact /BTC and /ETH to core and other catalog tickers to tape-catalog on port 8093. Each path serves one-second depth by default, one-minute averages with `?series=book1m` and up to eight hours of five-second perp and spot flow with `?series=cvd`. Depth takes millisecond bounds with an exclusive after and inclusive until. The browser prioritizes local depth it already observed and aligns saved dollar amounts when a market's price grid changes.

The default recorded books cover Binance, Bybit, OKX and Hyperliquid perps. The catalog uses Binance's top 20 on each side, Bybit's 1,000-level stream, OKX books and rounded Hyperliquid depth. A market without any selected venue uses its first listed perp. All listed trade streams contribute to CVD independently of depth coverage. Use `DEPTH_VENUES` to select perpetual book sources. The live chart continues to use all available venues. Missing or stale books and unobserved trades are never reconstructed from candles. The wallet liquidation map and published level grades require tracked BTC or ETH wallets.

The market publisher retains the original $50M group under `markets` for older readers and puts the remaining eligible markets under `additional_markets`. The dashboard, catalog collector and OI service read both groups. Deploy the OI reader and the catalog service ahead of the new dashboard. The OI reader overlaps Binance requests but spaces starts by 260 ms and stops queuing on rate limits. A market needs all its expected contracts for a saved OI point. Review ticker collisions in the catalog filters before adding new aliases.

### Audience report

The private report at [Tape audience](https://149-28-26-110.sslip.io/tape-analytics/) shows unique browsers and page loads for today, yesterday, seven days and thirty days in India Standard Time. Each period deduplicates browsers across its full date range. The counter retains up to 90 days of daily counts keyed by a hash of a random browser ID. Clearing browser storage or switching profiles can create a new viewer. Browsers that send Do Not Track or Global Privacy Control, automated browser sessions, and demo loads skip counting.

Open [Exclude this browser](https://saurabhmishrra.github.io/tape-reading-crypto/analytics.html#exclude) in each team browser profile. The setting takes effect locally and clears that ID’s recorded history when the collector is reachable. The same settings page can enable future counting.

The collector runs from `analytics/compose.yml` on the existing tape proxy network. In its deployment directory, keep `server.py`, `compose.yml`, a private `report-password` file readable by UID 65532, and a writable `data/` directory owned by that UID. The report uses username `tape`. Back up the SQLite database in `data/` and keep the password outside Git. The HTTPS proxy strips `/tape-analytics/` and forwards to `tape-analytics:8095`. The Pages build receives that public base URL via `VITE_ANALYTICS_BASE`.

The open-interest pane restores up to eight hours of shared one-minute observations for the perpetual contracts selected for each market. The recorder runs while the browser is closed. It reads the five bulk venue sources and rate-limits Binance reads for the listed contracts. Each stored point requires the whole contract basket. Missing minutes break the line. Every venue is counted one-sided; Bybit and Hyperliquid report longs plus shorts, so their figures are halved. Browser observations take precedence where the two histories overlap. The collection service uses `grader/oi-compose.yml` with `grader/{__init__,markets,oi_history}.py` mounted below its deployment directory and a writable `data/` owned by UID 65532. Route `/tape-oi/*` to `tape-oi:8096` after stripping the prefix.
