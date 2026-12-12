# Tape reading

A BTC/ETH liquidity map that checks whether its plotted levels hold more or less often than matched random levels.

## What the page shows

One screen, layout A. A top bar shows the coin switch, how many of the 12 venues are live, the pace of the tape against the usual rate for this hour, the IST clock and how old the grader files are. The map is a live liquidity heatmap with candles, large trades, liquidations and the graded levels drawn as lines. Under it, a tape strip shows prints on the same clock, either by venue or perp against spot. The right rail holds a book ladder with the levels placed in it, and the annotated tape. A drawer at the bottom opens the Lab, Flow, Study, Replay, Venues and Notes panels. Under 900 px wide the page becomes one column: the map, a two-lane strip, the tape, and a Panels menu in place of the drawer.

## The 12 venues

The browser reads public books and trades from six perpetual venues (Binance, Bybit, OKX, Bitget, Deribit, Hyperliquid) and six spot venues (Binance, Bybit, OKX, Coinbase, Kraken, Bitfinex). Four of them quote in USD: Coinbase, Kraken, Bitfinex and the Deribit perp. They are drawn at their own prices, a few bps off the USDT books, and marked USD in the Venues and Notes panels. The heatmap keeps the last 30 minutes of depth observed in this browser for each coin. When a shared depth collector is configured, BTC and ETH also restore the collector’s observed order books: the last 30 minutes at one-second resolution, and the last 24 hours as one-minute averages drawn to the left of it. Unobserved intervals stay blank. Candles and published levels load independently of this history. Hyperliquid uses rounded depth for the heatmap and native depth for quote quality, the ladder, and the study. Kraken verifies its top-ten checksum before applying a book to live features. The Venues panel shows spread, observed depth and market-impact estimates for each, and how much of Hyperliquid open interest the map's levels cover.

The Market dropdown ranks assets with at least $50M in combined one-sided open interest in the tracked perpetual contracts. It uses USDT perps on Binance, Bybit, OKX and Bitget, the Hyperliquid native perp universe, and USD and stablecoin perps on Deribit. The public `market-data` branch contains the last complete snapshot with its timestamp. The Mac publisher runs every 15 minutes while logged in and awake. Binance OI is requested at four starts per second once on that publisher, and other venues use shared market listings. Known token-lot contracts are grouped by underlying, with prices and quantities converted before book aggregation. New markets have live tape, books, heatmaps and on-device wall grades. The hosted level grader publishes BTC and ETH.

## Grading

The grader uses closed Hyperliquid candles. It starts an episode when price comes within 0.3% of a published level, and starts three placebos at comparable distances. Each level is shown with how often it held against how often a random price would have, in words, and with a count when there is too little data. The Lab compares the outcomes over the last 28 days. Confirmation uses nonoverlapping real and placebo outcome windows. The newest 30% of eligible six-hour blocks are held out, with a six-hour gap before the split. At least five UTC days of held-out data must agree in a one-sided test with variance inflation for serial dependence and Holm correction across exploratory rows. The historical reference keeps its original confirmation rule, with two corrections made on 11 Dec 2026. First, tape_reader counted a liquidation or stop cluster that price was already inside as swept on its first trade, so those episodes and their placebos are left out, as the hosted grader already does. Second, a wall pulled before price arrived is left out of the hold comparison, because a placebo cannot be pulled; its share is shown separately. The browser uses the same pulled-wall rule. The browser grades order-book walls separately and keeps those episodes on the device. The Notes panel gives the venues, the dates and limits of the historical reference sample, and the ideas that did not survive testing.

## Order-flow research

- **Flow** separates spot venues from the perpetual venues. It shows rolling taker buy and sell notional, session CVD, a price-by-price trade footprint, changes in observed resting bid and ask size, and public open interest and funding. Removed resting size can include fills. USD-quoted and USDT-quoted prices keep their native units. Basis is shown against the active reference book.
- **Replay** records accepted events and native book checkpoints in browser storage after you press Record. Recording stops on its own after 10 minutes with the tab hidden. Each Record period creates a separate session. The page reports retained recording time, and says so when the buffer overflows or storage fails. It also marks late and duplicate events, sequence discontinuities when the feed exposes them, and reconnects. Replay follows receive order and can export the capture window and complete observable book state. Raw capture rolls at 192 MiB or two days when new data arrives. The public feeds can publish aggregated trades and depth snapshots.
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

To generate grader files locally with public market data, run `.venv/bin/python -m grader.run --data-dir data --backfill-days 3`. The scheduled GitHub Actions run targets every five minutes and budgets 210 seconds, with shorter wallet discovery. Manual refreshes use the same shorter run. Manual backfills have a 600-second budget. The site reads one versioned `bundle.json` and checks both publication time and the closed-candle watermark. The last full bundle remains available when a run fails. Check health independently using the base URL for the grade files.

The optional VPS grader grades BTC and ETH each minute using closed Hyperliquid candles. It carries forward the published episode and wallet state. A background tracker adds wallets seen in BTC and ETH prints of at least $1,000 and refreshes positions on a schedule: wallets with a liquidation price or trigger within 10% of price every 10 minutes, other holders hourly, flat wallets every 3 hours or soon after they trade again. Orders are refreshed every 30 minutes for holders. The grade run and the tracker together stay under 450 request weight per minute, since the host shares Hyperliquid's per-IP limit with other services. Each minute's bundle also carries a per-price liquidation, stop, take-profit and entry map with the long/short skew of the tracked positions. The grader atomically switches to the new bundle only after validating it and checking that the candle watermark advanced. A failed cycle keeps the previous bundle and its episodes available. With `VITE_LIVE_GRADER_BASE` configured, the dashboard checks this feed every 15 seconds and consults the GitHub publication if the live candles fall more than two minutes behind or the request fails.

To run the service, seed a persistent directory with `a/state/`, `a/episodes/` and `a/bundle.json` from one checkout of the public data branch. Point a relative `current` symlink at `a` and give UID 65532 write access to the directory. Build from the repository root with `docker build -f grader/Dockerfile.live -t tape-grader .`, mount the directory at `/data`, and run the image behind an HTTPS proxy on internal port 8094. Use a restart policy and bound CPU and memory on a shared host. Only the public bundle and dated episode files are served.

The Mac backup checks the newest successful publication and candle watermark directly on the data branch. When either is seven minutes old, it runs the fast grader locally if a hosted attempt has stalled. Publication uses the same commit lease as GitHub Actions, so concurrent runs preserve the first successful update.

```sh
.venv/bin/python -m grader.health <grader-data-base>
```

Check the Actions history if publication falls behind. Scheduled runs can be delayed or dropped by GitHub Actions.

Designed and specified by @Saurabhmishrra · built with Claude.

Market data, not trade advice.

[MIT License](LICENSE)

### Shared BTC and ETH depth

Run `npm --prefix web run depth:build`, then run `node web/dist-depth/depthCollector.js` under Node.js 22 or later. The collector listens on `127.0.0.1:8093` by default. Set `DEPTH_DIR` to retain the last 30 minutes, and the 24 hours of one-minute averages served at `?series=book1m`, across restarts. Serve the read-only BTC and ETH endpoints through your HTTPS proxy and set `VITE_DEPTH_BASE` to that base path when building the dashboard. The recorder uses the same exchange adapters as the browser and stores only aggregated resting USD at each observed price bin. Its default archive includes Binance, Bybit, OKX and Hyperliquid perpetual books. Set `DEPTH_VENUES` to a comma-separated list of venue IDs to change archive coverage.

### Audience report

The private report at [Tape audience](https://149-28-26-110.sslip.io/tape-analytics/) shows unique browsers and page loads for today, yesterday, seven days and thirty days in India Standard Time. Each period deduplicates browsers across its full date range. The counter retains up to 90 days of daily counts keyed by a hash of a random browser ID. Clearing browser storage or switching profiles can create a new viewer. Browsers that send Do Not Track or Global Privacy Control, automated browser sessions, and demo loads skip counting.

Open [Exclude this browser](https://saurabhmishrra.github.io/tape-reading-crypto/analytics.html#exclude) in each team browser profile. The setting takes effect locally and clears that ID’s recorded history when the collector is reachable. The same settings page can enable future counting.

The collector runs from `analytics/compose.yml` on the existing tape proxy network. In its deployment directory, keep `server.py`, `compose.yml`, a private `report-password` file readable by UID 65532, and a writable `data/` directory owned by that UID. The report uses username `tape`. Back up the SQLite database in `data/` and keep the password outside Git. The HTTPS proxy strips `/tape-analytics/` and forwards to `tape-analytics:8095`. The Pages build receives that public base URL via `VITE_ANALYTICS_BASE`.

The open-interest pane restores up to eight hours of shared one-minute observations for the perpetual contracts selected for each market. The recorder runs while the browser is closed. It reads the five bulk venue sources and rate-limits Binance reads for the listed contracts. Each stored point requires the whole contract basket. Missing minutes break the line. Browser observations take precedence where the two histories overlap. The collection service uses `grader/oi-compose.yml` with `grader/{__init__,markets,oi_history}.py` mounted below its deployment directory and a writable `data/` owned by UID 65532. Route `/tape-oi/*` to `tape-oi:8096` after stripping the prefix.
