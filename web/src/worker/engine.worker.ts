import { AlgoWatch, hlFills } from '../engine/algos';
import { matchesScope, type MarketScope } from '../config';
import { CHIP_USD, TAPE_LIMITS, VENUES } from '../config';
import { rememberMarket, type MarketEntry } from '../data/markets';
import { hitPrintUsd } from '../app/hits';
import type { Candle, Coin, EpisodeRow, Liq, Trade, VenueId } from '../types';
import * as binance from '../feeds/binance';
import * as bitget from '../feeds/bitget';
import * as bybit from '../feeds/bybit';
import * as bitfinex from '../feeds/bitfinex';
import * as coinbase from '../feeds/coinbase';
import * as deribit from '../feeds/deribit';
import * as hyperliquid from '../feeds/hyperliquid';
import * as kraken from '../feeds/kraken';
import * as okx from '../feeds/okx';
import { ReconnectingSocket } from '../feeds/socket';
import { decode, type BookMsg, type Channels, type FeedEvent, type Order } from '../feeds/types';
import { VenueBook } from '../book/venueBook';
import { aggregate, binFor } from '../book/grid';
import { SweepDetector, type Sweep } from '../engine/sweeps';
import { LaneBuckets } from '../engine/lanes';
import { PaceMeter } from '../engine/pace';
import { ladderBins, TradedRing } from '../engine/ladder';
import { CandleBuilder, SHORT_CANDLE_LIMIT, SHORT_CANDLE_MS, fetchVenueKlines } from '../engine/candles';
import { GapReconnect, SnapshotBackoff, SteadyPoll } from '../engine/backoff';
import { CandleThrottle, pickReference, REFERENCE_ORDER } from '../engine/reference';
import { ColumnScheduler } from '../engine/columns';
import { fromVolume, HourlyVolume } from '../quality/metrics';
import { WallRegistry } from '../walls/wallRegistry';
import { PrintEpisodes } from '../grade/printEpisodes';
import { DeviceStorage } from '../grade/storage';
import { scorecardFromRows } from '../grade/stats';
import { BOOK_MAX_AGE, SUPPLEMENT_MAX_AGE, bookClock, bookIsLive, recent, TradeGate, type BookClock } from '../engine/freshness';
import { VenueFlowTracker } from '../research/flow';
import { derivativeSnapshots, hyperliquidContext, hyperliquidSnapshot } from '../research/derivatives';
import { MarketRecorder } from '../research/storage';
import { ReplenishmentStudy } from '../research/study';
import type { Absorb, CaptureEvent, DerivativeContext } from '../research/types';
import type { FeedStatus, WorkerIn, WorkerOut } from './protocol';

const MAX_AGE = 23 * 60 * 60_000;
const STALE_MS = 90_000;
const WATCHDOG_EVERY_MS = 30_000;
const AGE_LOG_EVERY_MS = 5 * 60_000;
const DAY = 24 * 60 * 60_000;
const DEPTH_LEVELS = 8;
const HIDDEN_STOP_MS = 10 * 60_000;
const MAX_PENDING_ABSORBS = 200;
/** Venues with no sequence number: a book that stays stale this long is resubscribed (through the gap throttle). */
const REFERENCE_HOLD_TICKS = 3;
const CHART_CANDLE_LIMIT = 1440;
const SHORT_KEEP_MS = SHORT_CANDLE_LIMIT * SHORT_CANDLE_MS; // 15 minutes: older short bars are never sent
const MINUTE_MS = 60_000;
const MAX_PENDING_SWEEPS = 200;
const STALE_RESUBSCRIBE = new Set<VenueId>(['kraken_spot', 'bitfinex_spot']);
const STALE_RESUBSCRIBE_MS = 20_000;
/** R37: least time between two drift snapshots of one Binance book. */
const DRIFT_COOLDOWN_MS = 30_000;

const worker = self as unknown as {
  onmessage: (event: MessageEvent<WorkerIn>) => void;
  postMessage(message: WorkerOut, transfer?: Transferable[]): void;
};
let current: Market | null = null;
worker.onmessage = ({ data }: MessageEvent<WorkerIn>) => {
  if (data.kind === 'scope') { current?.setScope(data.scope); return; }
  if (data.kind === 'ladderVenue') { current?.setLadderVenue(data.venue); return; }
  if (data.kind === 'record') { current?.setRecording(data.on); return; }
  if (data.kind === 'visibility') { current?.visibility(data.hidden); return; }
  // A coin switch keeps the user's recording choice and the hidden timer; the page shows the worker's health.
  const recording = current?.recording ?? false, hiddenSince = current?.hiddenSince ?? null;
  current?.close();
  current = new Market(data.coin, Date.now, data.market);
  current.visibility(hiddenSince !== null, hiddenSince ?? undefined);
  current.setRecording(recording);
  current.start();
};

export class Market {
  private books: Map<VenueId, VenueBook>;
  private roundedBook = new VenueBook('hyperliquid_perp', { guess: false });
  private roundedClock: BookClock | undefined;
  private clocks = new Map<VenueId, BookClock>();
  private timedOut = new Set<VenueId>();
  private tradeGate = new TradeGate();
  private flow = new VenueFlowTracker();
  private recorder: MarketRecorder;
  private study: ReplenishmentStudy;
  private contexts = new Map<VenueId, DerivativeContext>();
  private supplement: BookMsg | null = null;
  private lastContext = new Map<VenueId, number>();
  private gaps = new Set<VenueId>();
  private sockets: ReconnectingSocket[] = [];
  /** Trades mode: last message time per venue socket, for the stale-socket watchdog. */
  private watched = new Map<VenueId, { socket: ReconnectingSocket; at: number }>();
  private gates = new Map<VenueId, { gate: GapReconnect; socket: ReconnectingSocket }>();
  private liveAt = new Map<VenueId, number>();
  private openedAt = Date.now();
  private timers: ReturnType<typeof setInterval>[] = [];
  private depthTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private time = new ColumnScheduler();
  private histories = new Map<VenueId, CandleBuilder>();
  private shortHistories = new Map<VenueId, CandleBuilder>();
  private klines = new Map<VenueId, { at: number; state: 'loading' | 'done' | 'failed' }>();
  private reference: VenueId | null = null;
  private hadReference = false;
  private startupCandles: VenueId | undefined;
  private displayedCandleVenue: VenueId | null = null;
  private candlePosts = new CandleThrottle();
  private volumes = new HourlyVolume();
  private wallRegistry: WallRegistry;
  private episodes: PrintEpisodes;
  private store: DeviceStorage | null = null;
  private deviceRows = new Map<string, EpisodeRow>();
  private latest: Trade | null = null;
  private candleDirty = false;
  private chartSent: VenueId | null = null;
  private algos?: AlgoWatch;
  private tape: Trade[] = [];
  private largeOverflow: Trade[] = [];
  private prints: Trade[] = [];
  private liqs: Liq[] = [];
  private writes: EpisodeRow[] = [];
  private refreshDevice = true;
  private okxScale: number;
  private okxExtra: BookMsg | null = null;
  private absorbs: Absorb[] = [];
  private sweeps: Sweep[] = [];
  private sweepDetector: SweepDetector;
  private lanes: LaneBuckets;
  private pace: PaceMeter;
  private traded: TradedRing;
  private ladderVenue: VenueId | 'all' = 'all';
  private pendingReference: { venue: VenueId | null; ticks: number } | null = null;
  private paceKlines = new Map<VenueId, { at: number; state: 'loading' | 'done' | 'failed' }>();
  /** When the page went hidden, or null while it is visible. */
  hiddenSince: number | null = null;

  constructor(readonly coin: Coin, private clock: () => number = Date.now, private market?: MarketEntry,
    private archiveVenues?: ReadonlySet<VenueId>, private mode: 'full' | 'trades' = 'full') {
    this.books = new Map(VENUES.map(v => [v.id, new VenueBook(v.id, { guess: !this.depthOnly })]));
    if (market) rememberMarket(market);
    this.recorder = new MarketRecorder(coin);
    // The detector always runs in memory; only the recorder is gated by consent.
    this.study = new ReplenishmentStudy(sample => this.recorder.sample(sample), items => {
      this.absorbs.push(...items.filter(item => matchesScope(item.venue, this.scope)));
      if (this.absorbs.length > MAX_PENDING_ABSORBS) this.absorbs.splice(0, this.absorbs.length - MAX_PENDING_ABSORBS);
    });
    this.wallRegistry = new WallRegistry(coin);
    this.episodes = new PrintEpisodes(coin);
    this.okxScale = market?.feeds.okx_perp?.scale ?? okx.fallback(coin);
    this.sweepDetector = new SweepDetector(coin);
    this.lanes = new LaneBuckets(clock);
    this.pace = new PaceMeter(clock);
    this.traded = new TradedRing(binFor(coin), clock);
  }

  private scope: MarketScope = 'all';

  setScope(scope: MarketScope) {
    if (scope === this.scope) return;
    this.scope = scope;
    this.tape.length = this.largeOverflow.length = this.prints.length = 0;
    this.liqs.length = this.sweeps.length = this.absorbs.length = 0;
    this.sweepDetector = new SweepDetector(this.coin);
    this.ladderVenue = 'all';
  }

  setLadderVenue(venue: VenueId | 'all') {
    this.ladderVenue = venue === 'all' || (this.hasFeed(venue) && matchesScope(venue, this.scope)) ? venue : 'all';
  }

  private get depthOnly() { return this.archiveVenues !== undefined; }
  /** Trades mode: trade sockets and lanes only, no books, so a small server can record volume delta cheaply. */
  private get tradesOnly() { return this.mode === 'trades' && !this.depthOnly; }
  private get channels(): Channels { return this.depthOnly ? 'books' : this.tradesOnly ? 'trades' : 'all'; }
  private hasFeed(venue: VenueId) {
    return (!this.archiveVenues || this.archiveVenues.has(venue)) && (!this.market || this.market.feeds[venue] !== undefined);
  }
  private wire(venue: VenueId) { return this.market?.feeds[venue]?.wire ?? this.coin; }
  private units(venue: VenueId) { return this.market?.feeds[venue]?.units ?? 1; }

  private normalize<T extends FeedEvent>(event: T): T {
    const units = this.units(event.venue);
    if (event.coin === this.coin && units === 1) return event;
    const normalized = { ...event, coin: this.coin };
    if (normalized.kind === 'trade' || normalized.kind === 'liquidation') normalized.px /= units;
    else if (units !== 1) {
      const convert = ([price, size]: Order): Order => [price / units, size * units];
      normalized.bids = normalized.bids.map(convert);
      normalized.asks = normalized.asks.map(convert);
      // Count maps are keyed by price, so they move to the converted price with the same expression.
      if (normalized.counts) {
        const rekey = (counts: Map<number, number>) => new Map([...counts].map(([price, n]): [number, number] => [price / units, n]));
        normalized.counts = { bids: rekey(normalized.counts.bids), asks: rekey(normalized.counts.asks) };
      }
    }
    return normalized;
  }

  start() {
    const bybitPerp = this.wire('bybit_perp'), bybitSpot = this.wire('bybit_spot');
    const okxPerp = this.wire('okx_perp'), okxSpot = this.wire('okx_spot');
    const bitgetPerp = this.wire('bitget_perp'), deribitPerp = this.wire('deribit_perp');
    const hyperliquidPerp = this.wire('hyperliquid_perp'), coinbaseSpot = this.wire('coinbase_spot');
    const krakenSpot = this.wire('kraken_spot'), bitfinexSpot = this.wire('bitfinex_spot');
    this.startupCandles = REFERENCE_ORDER.find(venue => this.hasFeed(venue));
    if (!this.depthOnly && !this.tradesOnly && this.startupCandles) this.fetchMinutes(this.startupCandles, this.clock());
    this.checkpoint(Date.now());
    this.openBinance('binance_perp');
    this.openBinance('binance_spot');
    this.openOther('bybit_perp', bybit.urls(), ws => bybit.subscribe(ws, bybitPerp, 'bybit_perp', this.channels),
      raw => bybit.parse(raw, { coin: bybitPerp }), 20_000, () => '{"op":"ping"}');
    this.openOther('okx_perp', okx.urls(), ws => okx.subscribe(ws, okxPerp, 'okx_perp', this.channels),
      raw => this.okxScale > 0 ? okx.parse(raw, { coin: okxPerp, scale: this.okxScale }) : [], 20_000, () => 'ping');
    this.openOther('bybit_spot', bybit.urls('bybit_spot'), ws => bybit.subscribe(ws, bybitSpot, 'bybit_spot', this.channels),
      raw => bybit.parse(raw, { coin: bybitSpot, venue: 'bybit_spot' }), 20_000, () => '{"op":"ping"}');
    // OKX spot sizes are base coin already, so there is no contract multiplier to wait for.
    this.openOther('okx_spot', okx.urls(), ws => okx.subscribe(ws, okxSpot, 'okx_spot', this.channels),
      raw => okx.parse(raw, { coin: okxSpot, scale: 1, venue: 'okx_spot' }), 20_000, () => 'ping');
    this.openOther('bitget_perp', bitget.urls(), ws => bitget.subscribe(ws, bitgetPerp, this.channels),
      raw => bitget.parse(raw, { coin: bitgetPerp }), 30_000, () => 'ping');
    this.openOther('deribit_perp', deribit.urls(), ws => deribit.subscribe(ws, deribitPerp, this.channels),
      raw => deribit.parse(raw, { coin: deribitPerp, linear: this.market?.feeds.deribit_perp?.linear }),
      undefined, undefined, { reply: deribit.reply });
    if (this.channels === 'all' && this.hasFeed('hyperliquid_perp')) {
      const watch = this.algos = new AlgoWatch(this.coin);
      this.every(() => {
        const items = watch.flush(this.clock());
        if (items.length) this.send({ kind: 'algos', coin: this.coin, items });
      }, 2000);
    }
    this.openOther('hyperliquid_perp', hyperliquid.urls(), ws => hyperliquid.subscribe(ws, hyperliquidPerp, this.channels),
      raw => {
        const m = decode(raw);
        if (m?.channel === 'activeAssetCtx' && m.data?.coin === hyperliquidPerp && m.data.ctx) {
          const at = Date.now();
          if (at - (this.lastContext.get('hyperliquid_perp') ?? 0) >= 15_000) {
            const context = hyperliquidContext(m.data.ctx, at);
            if (context) this.context(context);
          }
          return [];
        }
        // Inspect individual fills before orderPrints merges them for the tape.
        if (m?.channel === 'trades') this.algos?.add(hlFills(m, hyperliquidPerp, this.units('hyperliquid_perp')));
        return hyperliquid.parse(m, { coin: hyperliquidPerp });
      }, 30_000, () => '{"method":"ping"}');
    if (!this.tradesOnly && this.hasFeed('hyperliquid_perp')) this.openRoundedHyperliquid();
    let useRest = false;
    this.openOther('coinbase_spot', coinbase.urls(), ws => coinbase.subscribe(ws, coinbaseSpot, !useRest, this.channels), raw => {
      if (decode(raw)?.type === 'error') useRest = true;
      return coinbase.parse(raw, { coin: coinbaseSpot });
    });

    this.openOther('kraken_spot', kraken.urls(), ws => kraken.subscribe(ws, krakenSpot, this.channels),
      raw => kraken.parse(raw, { coin: krakenSpot }), 30_000, kraken.ping);
    // The chanId map belongs to one connection, so every (re)connect starts a new session.
    let bitfinexSession = bitfinex.session();
    this.openOther('bitfinex_spot', bitfinex.urls(), ws => { bitfinexSession = bitfinex.session(); bitfinex.subscribe(ws, bitfinexSpot, this.channels); },
      raw => bitfinex.parse(raw, { coin: bitfinexSpot, session: bitfinexSession }), undefined, undefined, { wantsReconnect: bitfinex.wantsReconnect });

    const coinbasePoll = new SteadyPoll(10_000);
    const readCoinbase = () => {
      if (this.tradesOnly || !this.hasFeed('coinbase_spot')) return;
      if (this.books.get('coinbase_spot')!.ready && !useRest) return;
      if (!coinbasePoll.due(Date.now())) return;
      void coinbase.fetchSnapshot(coinbaseSpot).then(book => {
        coinbasePoll.ok(Date.now());
        if (this.closed || this.books.get('coinbase_spot')!.ready && !useRest) return;
        this.events([book]);
      }).catch(() => coinbasePoll.fail(Date.now()));
    };
    if (!this.tradesOnly) this.every(readCoinbase, 10_000);
    if (this.hasFeed('okx_perp')) void okx.multiplier(okxPerp).then(scale => {
      if (this.closed || scale === this.okxScale) return;
      this.okxScale = scale;
      this.clear('okx_perp');
      this.okxExtra = null;
      this.okxSocket?.reconnect();
    }).catch(() => {});
    const okxPoll = new SteadyPoll(60_000);
    const fillOkx = () => {
      if (this.tradesOnly || !this.hasFeed('okx_perp') || this.okxScale <= 0) return;
      if (!okxPoll.due(Date.now())) return;
      void okx.fullBook(okxPerp, this.okxScale).then(snapshot => {
        okxPoll.ok(Date.now());
        if (this.closed || !bookClock(snapshot, Date.now(), SUPPLEMENT_MAX_AGE)) return;
        this.okxExtra = this.normalize(snapshot);
        this.updateSupplement(Date.now());
      }).catch(() => okxPoll.fail(Date.now()));
    };
    if (this.tradesOnly) {
      this.every(() => this.laneChunk(), 1000);
      this.every(() => this.watchdog(), WATCHDOG_EVERY_MS);
      this.every(() => this.logAges(), AGE_LOG_EVERY_MS);
      return;
    }
    fillOkx();
    this.every(fillOkx, 5000);
    if (this.depthOnly) {
      this.scheduleDepth();
      return;
    }
    const readDerivatives = () => {
      void derivativeSnapshots(this.coin, context => this.context(context), this.market);
      const at = Date.now(), last = this.lastContext.get('hyperliquid_perp') ?? 0;
      if (this.hasFeed('hyperliquid_perp') && at - last >= MINUTE_MS) {
        void hyperliquidSnapshot(hyperliquidPerp).then(context => {
          if (context && (this.lastContext.get('hyperliquid_perp') ?? 0) === last) this.context(context);
        }).catch(() => {});
      }
    };
    readDerivatives();
    this.every(readDerivatives, 60_000);

    if (typeof indexedDB !== 'undefined') {
      this.store = new DeviceStorage();
      void this.store.all().then(rows => {
        if (this.closed) return;
        for (const r of rows) if (!this.deviceRows.has(r.id) && r.status === 'closed') this.deviceRows.set(r.id, r);
        this.refreshDevice = true;
        return this.store?.prune(Date.now() - 28 * DAY);
      }).catch(() => { this.store = null; });
    }
    this.every(() => this.flush(), 200);
    this.every(() => { this.sweep(); this.recorder.flush(); }, 1000);
    this.every(() => this.column(), 1000);
    this.every(() => this.laneChunk(), 1000);
    this.every(() => this.paceMessage(), 5000);
    this.every(() => this.ladder(), 500);
    this.every(() => this.quality(), 2000);
    this.every(() => this.walls(), 5000);
    this.every(() => this.device(), 60_000);
    this.device();
  }

  private okxSocket: ReconnectingSocket | null = null;

  get recording() {
    return this.recorder.health.recording;
  }

  setRecording(on: boolean) {
    this.recorder.setRecording(on);
    // Replay needs a full book to start from, so a checkpoint opens every recording.
    if (on) this.checkpoint(this.clock());
  }

  visibility(hidden: boolean, since = this.clock()) {
    this.hiddenSince = hidden ? this.hiddenSince ?? since : null;
  }

  /** Recording ends after the tab has been hidden for ten minutes; it never resumes by itself. */
  sweep(now = this.clock()) {
    if (this.recording && this.hiddenSince !== null && now - this.hiddenSince >= HIDDEN_STOP_MS) this.setRecording(false);
  }

  close() {
    this.closed = true;
    clearTimeout(this.depthTimer);
    this.timers.forEach(clearInterval);
    this.sockets.forEach(socket => socket.close());
    this.gates.forEach(({ gate }) => gate.close());
    void this.recorder.close();
    this.persist();
  }

  /** Trades mode: a socket that is up but silent for 90 s (half-open, or its subscription dropped) is reconnected. */
  private watchdog(now = Date.now()) {
    for (const [venue, w] of this.watched) {
      if (w.socket.status !== 'up' || now - w.at < STALE_MS) continue;
      w.at = now; // give the new connection its own 90 s
      console.log(`${this.coin} ${venue}: no message for ${STALE_MS / 1000}s, reconnecting`);
      w.socket.reconnect();
    }
  }

  private logAges(now = Date.now()) {
    const ages = [...this.watched].map(([venue, w]) => `${venue}=${Math.round((now - w.at) / 1000)}s`);
    console.log(`${this.coin} trades last message age: ${ages.join(' ')}`);
  }

  private watch(venue: VenueId, socket: ReconnectingSocket) {
    if (this.tradesOnly) this.watched.set(venue, { socket, at: Date.now() });
  }

  private heard(venue: VenueId) {
    const w = this.watched.get(venue);
    if (w) w.at = Date.now();
  }

  private every(fn: () => void, ms: number) {
    this.timers.push(setInterval(fn, ms));
  }

  private scheduleDepth() {
    // Sample away from the second boundary so timer jitter cannot put consecutive samples in the same second.
    this.depthTimer = setTimeout(() => {
      this.column();
      if (!this.closed) this.scheduleDepth();
    }, 1200 - Date.now() % 1000);
  }

  private send(message: WorkerOut) {
    if (!this.closed) worker.postMessage(this.scope === 'all' ? message : { ...message, scope: this.scope });
  }

  private openBinance(venue: binance.BinanceVenue) {
    if (!this.hasFeed(venue)) return;
    const coin = this.wire(venue), endpoint = binance.urls(coin, venue);
    const context = { coin, venue };
    let tradesUp = false;
    if (!this.depthOnly) {
      const trades: ReconnectingSocket = new ReconnectingSocket(endpoint.trades, {
        onMessage: raw => { this.heard(venue); this.events(binance.parse(raw, context)); }, maxAgeMs: MAX_AGE,
        onStatus: state => {
          if (state === 'up') { tradesUp = true; this.heard(venue); }
          if (state === 'down' && tradesUp) {
            tradesUp = false;
            this.tradeBoundary(venue, 'reconnect');
          }
        },
      });
      this.sockets.push(trades);
      this.watch(venue, trades);
    }
    if (this.tradesOnly) return;
    const book = this.books.get(venue)!;
    let buffer: BookMsg[] = [], revision = 0, connected = false, fetching = false, drifting = false, driftAt = 0;
    const backoff = new SnapshotBackoff();
    const allowed = () => backoff.next(Date.now()) === 0;
    const sync = () => {
      if (fetching || !connected || this.closed || !allowed()) return;
      fetching = true;
      const generation = revision;
      const settled = () => { if (revision === generation) { fetching = false; drifting = false; } };
      void binance.fetchSnapshot(coin, venue).then(snapshot => {
        backoff.ok(Date.now());
        if (this.closed || generation !== revision) return;
        this.events([snapshot]);
        const pending = buffer;
        buffer = [];
        for (const msg of pending) {
          if (book.needsSnapshot) break;
          this.events([msg]);
        }
      }).catch(() => backoff.fail(Date.now())).finally(settled);
    };
    this.sockets.push(new ReconnectingSocket(endpoint.book, {
      maxAgeMs: MAX_AGE,
      onOpen: () => { connected = true; sync(); },
      onStatus: state => {
        if (state === 'down') {
          const wasConnected = connected;
          connected = false;
          fetching = false;
          revision++;
          buffer = [];
          if (wasConnected) this.clear(venue, 'reconnect');
        }
      },
      onMessage: raw => {
        for (const event of binance.parse(raw, context)) {
          if (event.kind !== 'delta') continue;
          if (book.needsSnapshot) {
            if (buffer.length >= 1000) {
              this.clear(venue, 'sequence');
              buffer = [];
            }
            buffer.push(event);
            sync();
          } else {
            this.events([event]);
            if (book.needsSnapshot) {
              buffer.push(event);
              sync();
            } else if (drifting && buffer.length < 1000) {
              // A drift snapshot replaces a live book: deltas that arrive meanwhile are replayed on top of it.
              buffer.push(event);
            }
          }
        }
      },
    }));
    this.every(() => {
      if (book.needsSnapshot) { sync(); return; }
      // R37: the REST snapshot froze coverage; ask for a new one before mid runs past it (through the same backoff).
      const now = Date.now();
      if (fetching || !connected || now - driftAt < DRIFT_COOLDOWN_MS || !book.nearSnapshotEdge() || !allowed()) return;
      driftAt = now;
      drifting = true;
      sync();
    }, 1000);
  }

  private openOther(venue: VenueId, url: string, onOpen: (ws: WebSocket) => void,
                    parse: (raw: string) => FeedEvent[], pingMs?: number, ping?: () => string,
                    extra: { reply?: (raw: string) => string | null; wantsReconnect?: (raw: string) => boolean } = {}) {
    if (!this.hasFeed(venue)) return;
    let connected = false;
    // R23: a gap asks for a new snapshot by resubscribing, which the snapshot backoff spaces out.
    const gate = new GapReconnect(() => socket.reconnect());
    const socket: ReconnectingSocket = new ReconnectingSocket(url, {
      onOpen, pingMs, ping,
      onMessage: raw => {
        this.heard(venue);
        const answer = extra.reply?.(raw);
        if (answer) socket.send(answer);
        if (extra.wantsReconnect?.(raw)) gate.request();
        if (this.events(parse(raw))) gate.request();
      },
      onStatus: state => {
        if (state === 'up') { connected = true; this.heard(venue); }
        if (state === 'down' && connected) {
          connected = false;
          this.clear(venue, 'reconnect');
          this.tradeBoundary(venue, 'reconnect');
        }
      },
    });
    if (venue === 'okx_perp') this.okxSocket = socket;
    this.gates.set(venue, { gate, socket });
    this.sockets.push(socket);
    this.watch(venue, socket);
  }

  private openRoundedHyperliquid() {
    const coin = this.wire('hyperliquid_perp');
    let connected = false;
    this.sockets.push(new ReconnectingSocket(hyperliquid.urls(), {
      onOpen: ws => hyperliquid.subscribeRounded(ws, coin),
      pingMs: 30_000, ping: () => '{"method":"ping"}',
      onStatus: status => {
        if (status === 'up') connected = true;
        if (status !== 'down' || !connected || this.closed) return;
        connected = false;
        this.roundedBook.clear();
        this.roundedClock = undefined;
        this.recorder.record({ at: this.clock(), kind: 'boundary', venue: 'hyperliquid_perp',
          channel: 'book', reason: 'reconnect', precision: 'rounded' });
      },
      onMessage: raw => {
        const at = this.clock();
        for (const event of hyperliquid.parse(raw, { coin, precision: 'rounded' })) {
          if (event.kind !== 'snapshot') continue;
          const book = this.normalize(event);
          const clock = bookClock(book, at);
          if (!clock || clock.exchange! < (this.roundedClock?.exchange ?? 0)) continue;
          if (this.roundedBook.apply(book) !== 'ok' || !this.roundedBook.ready) {
            this.roundedClock = undefined;
            this.recorder.record({ at, kind: 'boundary', venue: 'hyperliquid_perp', channel: 'book',
              reason: 'reset', precision: 'rounded' });
            continue;
          }
          this.roundedClock = clock;
          this.recorder.record({ at, kind: 'book', book, clock });
        }
      },
    }));
  }

  private checkpoint(at: number) {
    if (this.tradesOnly) return;
    this.recorder.checkpoint(at, () => [...this.books.values()].map(book => ({
      state: book.snapshot(), clock: this.clocks.get(book.venue) ?? null,
    })), () => ({ state: this.roundedBook.snapshot(), clock: this.roundedClock ?? null }));
  }

  private clear(venue: VenueId, reason: Extract<CaptureEvent, { kind: 'boundary' }>['reason'] = 'reset') {
    if (this.closed) return;
    if (this.clocks.delete(venue) || reason === 'sequence' || reason === 'checksum') this.gaps.add(venue);
    this.recorder.record({ at: Date.now(), kind: 'boundary', venue, channel: 'book', reason });
    this.books.get(venue)!.clear();
    this.wallRegistry.clear(venue);
    this.flow.clear(venue);
    this.study.reset(venue);
    if (venue === 'okx_perp') {
      this.okxExtra = null;
      this.updateSupplement(Date.now());
    }
  }

  private tradeBoundary(venue: VenueId, reason: 'reconnect' | 'sequence', missing?: [number, number], at = Date.now()) {
    if (this.closed) return;
    this.recorder.record({ at, kind: 'boundary', venue, channel: 'trade', reason, missing });
    this.study.reset(venue);
  }

  private context(context: DerivativeContext) {
    if (this.closed || context.exchange !== null && !recent(context.exchange, context.at, 180_000)) return;
    const units = this.units(context.venue);
    context = { ...context, mark: context.mark / units, oiBase: context.oiBase * units };
    this.contexts.set(context.venue, context);
    this.lastContext.set(context.venue, context.at);
    this.recorder.record({ at: context.at, kind: 'derivative', context });
  }

  private updateSupplement(now: number) {
    if (this.okxExtra && !bookClock(this.okxExtra, now, SUPPLEMENT_MAX_AGE)) this.okxExtra = null;
    const next = this.okxExtra && this.live('okx_perp', now) ? this.okxExtra : null;
    if (this.supplement === next) return;
    this.supplement = next;
    this.books.get('okx_perp')!.extend(next);
    this.recorder.record({ at: now, kind: 'supplement', book: next });
  }

  private live(venue: VenueId, at: number) {
    return this.books.get(venue)!.ready && bookIsLive(this.clocks.get(venue), at);
  }

  private events(items: FeedEvent[]) {
    if (this.closed) return false;
    let gap = false;
    const at = Date.now();
    this.checkpoint(at);
    for (const raw of items) {
      if (raw.coin !== this.wire(raw.venue)) continue;
      const event = this.normalize(raw);
      const { venue } = event;
      if (this.tradesOnly) {
        if (event.kind !== 'trade') continue;
        const gate = this.tradeGate.inspect(event, at);
        if (gate.drop) continue;
        if (gate.jump) this.tradeBoundary(venue, 'sequence', gate.jump, at);
        this.lanes.add(event);
        continue;
      }
      if (event.kind === 'trade') {
        if (this.depthOnly) continue;
        const gate = this.tradeGate.inspect(event, at);
        if (gate.drop) {
          this.recorder.record({ at, kind: 'rejected', venue, channel: 'trade', reason: gate.drop, exchange: event.t, id: event.id });
          continue;
        }
        if (gate.jump) this.tradeBoundary(venue, 'sequence', gate.jump, at);
        this.recorder.record({ at, kind: 'trade', trade: event });
        this.flow.trade(event, at, this.live(venue, at));
        if (this.live(venue, at)) this.study.trade(event, at);
        this.onTrade(event);
      } else if (event.kind === 'liquidation') {
        if (this.depthOnly) continue;
        if (!recent(event.t, at, 10_000)) {
          this.recorder.record({ at, kind: 'rejected', venue, channel: 'liquidation', reason: 'late', exchange: event.t });
          continue;
        }
        this.recorder.record({ at, kind: 'liquidation', liquidation: event });
        if (matchesScope(venue, this.scope)) this.liqs.push(event);
        if (this.liqs.length > 1000) this.liqs.shift();
      } else if (this.onBook(event, at)) gap = true;
    }
    return gap;
  }

  private onBook(event: BookMsg, at: number) {
    const { venue } = event, book = this.books.get(venue)!;
    const clock = bookClock(event, at), previous = this.clocks.get(venue), wasLive = this.live(venue, at);
    const lateSnapshot = event.kind === 'snapshot' && !venue.startsWith('binance_')
      && clock?.exchange != null && previous?.exchange != null && clock.exchange < previous.exchange;
    if (!clock || lateSnapshot) {
      this.recorder.record({ at, kind: 'rejected', venue, channel: 'book', reason: 'late', exchange: event.t });
      if (event.kind === 'delta' && !book.needsSnapshot) {
        this.clear(venue);
        return true;
      }
      if (event.kind === 'snapshot' && !wasLive) this.gaps.add(venue);
      return false;
    }
    const depth = (): [Order[], Order[]] => [book.nativeLevels('bid').slice(0, DEPTH_LEVELS),
      book.nativeLevels('ask').slice(0, DEPTH_LEVELS)];
    const before = wasLive && !this.depthOnly ? depth() : null;
    const result = book.apply(event);
    if (result === 'gap' || result === 'checksum') {
      this.clear(venue, result === 'checksum' ? 'checksum' : 'sequence');
      return true;
    }
    if (result !== 'ok') {
      if (book.needsSnapshot) this.recorder.record({ at, kind: 'rejected', venue, channel: 'book', reason: 'unlinked', exchange: event.t });
      return false;
    }
    this.recorder.record({ at, kind: 'book', book: event, clock });
    if (!book.ready) {
      this.clocks.delete(venue);
      this.study.reset(venue);
      this.flow.clear(venue);
      return false;
    }
    this.clocks.set(venue, clock);
    this.timedOut.delete(venue);
    this.gaps.delete(venue);
    if (venue === 'okx_perp') this.updateSupplement(at);
    if (this.depthOnly) return false;
    if (!wasLive || event.source === 'rest') this.study.reset(venue);
    const next = depth(), mid = book.mid()!;
    this.flow.book(venue, mid, at, event.source === 'rest' ? null : before, next);
    if (!event.source && (event.bids.length || event.asks.length)) this.study.book(venue, at, clock.exchange, next);
    return false;
  }

  private displayTrade(event: Trade) {
    this.sweepDetector.add(event);
    this.tape.push(event);
    // A burst of small prints must not evict size-filtered trades before the UI or audio gate sees them.
    if (this.tape.length > TAPE_LIMITS.tapePrints) {
      const oldest = this.tape.shift()!;
      if (oldest.usd >= CHIP_USD(this.coin)) {
        this.largeOverflow.push(oldest);
        // Hand off full batches early. The visible tape has a row limit, but the
        // worker must not silently lose qualifying trades even in an all-large burst.
        if (this.largeOverflow.length >= TAPE_LIMITS.bigPrints) {
          this.send({ kind: 'tape', coin: this.coin, items: this.largeOverflow.splice(0) });
        }
      }
    }
    if (event.usd >= hitPrintUsd(this.coin)) {
      this.prints.push(event);
      if (this.prints.length >= 1000) this.send({ kind: 'prints', coin: this.coin, items: this.prints.splice(0) });
    }
  }

  private onTrade(event: Trade) {
    if (matchesScope(event.venue, this.scope)) this.displayTrade(event);
    this.volumes.add(event);
    this.wallRegistry.onTrade(event);
    this.lanes.add(event);
    this.traded.add(event);
    if (event.venue === this.reference) this.pace.add(event);
    // Every venue keeps 5-second bars, so a reference handover shows the new venue's full short history.
    if (Date.now() - event.t > 10_000) return;
    this.shortBuilder(event.venue).onTick(event.t, event.px, event.usd);
    if (event.venue !== this.reference && event.venue !== this.displayedCandleVenue) return;
    this.builder(event.venue).onTick(event.t, event.px, event.usd);
    this.candleDirty = true;
    if (event.venue !== this.reference) return;
    if (!this.latest || event.t >= this.latest.t) this.latest = event;
    this.record(this.episodes.onPrice(event.px, event.t, this.wallRegistry.walls()));
    this.writes.push(...this.episodes.takeOpened());
  }

  private flush() {
    const coin = this.coin;
    if (this.tape.length) {
      this.send({ kind: 'tape', coin, items: this.largeOverflow.concat(this.tape) });
      this.largeOverflow.length = this.tape.length = 0;
    }
    if (this.prints.length) this.send({ kind: 'prints', coin, items: this.prints.splice(0) });
    if (this.liqs.length) this.send({ kind: 'liqs', coin, items: this.liqs.splice(0) });
    if (this.absorbs.length) this.send({ kind: 'absorb', coin, items: this.absorbs.splice(0) });
    this.sweeps.push(...this.sweepDetector.flush(this.clock()));
    if (this.sweeps.length > MAX_PENDING_SWEEPS) this.sweeps.splice(0, this.sweeps.length - MAX_PENDING_SWEEPS);
    if (this.sweeps.length) this.send({ kind: 'sweeps', coin, items: this.sweeps.splice(0) });
    const now = Date.now();
    if (this.candleDirty && this.candlePosts.due(now)) {
      const candidate = this.reference ?? (this.hadReference ? null : this.startupCandles);
      let venue = candidate ?? this.displayedCandleVenue;
      if (candidate && this.displayedCandleVenue && candidate !== this.displayedCandleVenue) {
        // Keep the displayed history until the new feed has enough recent bars for the default view.
        const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
        const recent = this.builder(candidate).candles().slice(-6)
          .filter(bar => bar.t >= minute - 5 * MINUTE_MS && bar.t < minute);
        if (recent.length < 4 || recent.at(-1)!.t < minute - MINUTE_MS) venue = this.displayedCandleVenue;
      }
      if (venue) {
        const builder = this.builder(venue);
        if (builder.raw().length) {
          this.displayedCandleVenue = venue;
          // A venue handover always replaces both series. Small initial histories cost less to send as-is.
          const full = this.chartSent !== venue || builder.raw().length < 64;
          const minute = builder.takeUpdate(CHART_CANDLE_LIMIT, -Infinity, full);
          const short = this.shortBuilder(venue).takeUpdate(SHORT_CANDLE_LIMIT, now - SHORT_KEEP_MS, full);
          this.send({ kind: 'candles', coin, venue, candles: minute.bars, short: short.bars,
            ...(!full && { keep: [minute.first, short.first] as [number, number] }) });
          this.chartSent = venue;
        }
      }
      this.candleDirty = false;
    }
    this.persist();
  }

  private shortBuilder(venue: VenueId) {
    let b = this.shortHistories.get(venue);
    if (!b) this.shortHistories.set(venue, b = new CandleBuilder(SHORT_CANDLE_MS, SHORT_CANDLE_LIMIT));
    return b;
  }

  private builder(venue: VenueId) {
    let b = this.histories.get(venue);
    if (!b) this.histories.set(venue, b = new CandleBuilder());
    return b;
  }

  /**
   * Switches the reference for prints, pace and wall episodes. Candles hand over once the new history is usable.
   * A new pick must hold for three consecutive calls (one per second) before it takes over, except the first
   * pick from nothing. The first pick can reuse prefetched history. Later picks refresh it.
   */
  private setReference(next: VenueId | null, now: number) {
    const firstSelection = !this.hadReference;
    let switched = false;
    if (next === this.reference) this.pendingReference = null;
    else if (this.reference === null) switched = true;
    else {
      const p = this.pendingReference;
      this.pendingReference = p && p.venue === next ? { venue: next, ticks: p.ticks + 1 } : { venue: next, ticks: 1 };
      switched = this.pendingReference.ticks >= REFERENCE_HOLD_TICKS;
    }
    if (switched) {
      this.pendingReference = null;
      this.reference = next;
      this.hadReference ||= next !== null;
      this.latest = null;
      this.candleDirty = true;
      this.pace.reset(now);
      // The old venue's usual rate is not this one's: show no baseline until its 1h data lands.
      this.pace.setUsual([]);
    }
    const venue = this.reference;
    if (!venue) return;
    const k = this.klines.get(venue);
    const candleAge = k ? now - k.at : Infinity;
    if (!k || k.state === 'failed' && candleAge >= 30_000 ||
      switched && k.state !== 'loading' && (!firstSelection || candleAge >= 10_000)) this.fetchMinutes(venue, now);
    const h = this.paceKlines.get(venue);
    if (switched || !h || h.state === 'failed' && now - h.at >= 30_000) this.fetchHours(venue, now);
  }

  private fetchMinutes(venue: VenueId, now: number) {
    this.klines.set(venue, { at: now, state: 'loading' });
    const seed = (candles: Candle[]) => {
      if (this.closed) return;
      const units = this.units(venue);
      const series = units === 1 ? candles : candles.map(c => ({ ...c, o: c.o / units,
        h: c.h / units, l: c.l / units, c: c.c / units }));
      this.builder(venue).seed(series, this.clock());
      if (venue === this.reference || venue === this.displayedCandleVenue ||
        !this.hadReference && venue === this.startupCandles) this.candleDirty = true;
    };
    void fetchVenueKlines(venue, this.wire(venue), '1m', CHART_CANDLE_LIMIT, fetch, seed).then(candles => {
      if (this.closed) return;
      if (!candles.length) throw new Error('No candles returned');
      seed(candles);
      this.klines.set(venue, { at: Date.now(), state: 'done' });
    }).catch(() => { this.klines.set(venue, { at: Date.now(), state: 'failed' }); });
  }

  private fetchHours(venue: VenueId, now: number) {
    this.paceKlines.set(venue, { at: now, state: 'loading' });
    void fetchVenueKlines(venue, this.wire(venue), '1h', 720).then(candles => {
      if (this.closed) return;
      this.paceKlines.set(venue, { at: Date.now(), state: 'done' });
      if (venue === this.reference) this.pace.setUsual(candles);
    }).catch(() => { this.paceKlines.set(venue, { at: Date.now(), state: 'failed' }); });
  }

  private laneChunk() {
    const chunk = this.lanes.drain(this.clock());
    if (!chunk.n || this.closed) return;
    worker.postMessage({ kind: 'lanes', coin: this.coin, ...chunk }, [chunk.buy.buffer as ArrayBuffer, chunk.sell.buffer as ArrayBuffer]);
  }

  private paceMessage() {
    const now = this.clock();
    this.send({ kind: 'pace', coin: this.coin, ratio: this.pace.ratio(now), usualPerMin: this.pace.usualPerMin(now), livePerMin: this.pace.livePerMin(now) });
  }

  /** Book levels around mid for the chosen venue, or summed over every live book like the heat grid. */
  private ladder() {
    const now = this.clock(), live = [...this.books.values()].filter(b => this.live(b.venue, now) && matchesScope(b.venue, this.scope));
    const books = this.ladderVenue === 'all' ? live : live.filter(b => b.venue === this.ladderVenue);
    const mid = (books.find(b => b.venue === this.reference) ?? books[0])?.mid();
    if (!mid) {
      // No live book: say so with an empty ladder, so the page does not keep the last rows up.
      this.send({ kind: 'ladder', coin: this.coin, venue: this.ladderVenue, t: now, p0: 0, bin: binFor(this.coin),
        bids: [], asks: [], tradedBuy: [], tradedSell: [] });
      return;
    }
    const bins = ladderBins(books, this.coin, mid);
    this.send({ kind: 'ladder', coin: this.coin, venue: this.ladderVenue, t: now, ...bins, ...this.traded.window(this.ladderVenue, bins.p0, now, this.scope) });
  }

  private column() {
    const now = Date.now(), coin = this.coin, t = Math.floor(now / 1000) * 1000;
    const next = this.time.tick(now);
    if (next === 'skip') return;
    if (typeof next !== 'string') this.send({ kind: 'gap', coin, range: next.gap });
    const venues: FeedStatus[] = VENUES.map(({ id }) => {
      if (!this.hasFeed(id)) return { id, state: 'unlisted', receivedMs: null, exchangeMs: null, lagMs: null };
      const clock = this.clocks.get(id);
      const receivedMs = clock === undefined ? null : Math.max(0, now - clock.received);
      const exchangeMs = clock?.exchange == null ? null : Math.max(0, now - clock.exchange);
      const up = this.live(id, now);
      if (up) this.liveAt.set(id, now);
      else if (STALE_RESUBSCRIBE.has(id) && now - (this.liveAt.get(id) ?? this.openedAt) > STALE_RESUBSCRIBE_MS) {
        const open = this.gates.get(id);
        if (open?.socket.status === 'up') {
          open.gate.request();
          // Asked once: the next ask waits another STALE_RESUBSCRIBE_MS, so a socket that recovers is left alone.
          this.liveAt.set(id, now);
        }
      }
      if (!up && clock && !this.timedOut.has(id)) {
        this.timedOut.add(id);
        this.recorder.record({ at: now, kind: 'boundary', venue: id, channel: 'book', reason: 'stale' });
        this.wallRegistry.clear(id);
        this.study.reset(id);
        this.flow.clear(id);
      }
      return { id, lagMs: exchangeMs ?? receivedMs, exchangeMs, receivedMs, state: up ? 'up'
        : this.gaps.has(id) || receivedMs !== null && receivedMs <= 60_000 ? 'gap' : 'down' };
    });
    this.updateSupplement(now);
    this.checkpoint(now);
    const active = venues.filter(v => v.state === 'up').map(v => this.books.get(v.id)!);
    const nextReference = pickReference(new Set(active.map(b => b.venue)));
    if (this.depthOnly) this.reference = nextReference;
    else this.setReference(nextReference, now);
    const reference = this.latest && recent(this.latest.t, now, BOOK_MAX_AGE) ? this.latest : null;
    const first = active.find(b => b.venue === this.reference) ?? active[0];
    const px = reference?.px ?? first?.mid();
    if (px) {
      if (!this.depthOnly) this.send({ kind: 'tick', coin, t, px, venue: reference?.venue ?? first!.venue });
      const selected = active.filter(book => matchesScope(book.venue, this.scope));
      if (selected.length) {
        const roundedLive = this.roundedBook.ready && bookIsLive(this.roundedClock, now);
        const chartBooks = selected.map(b => b.venue === 'hyperliquid_perp' && roundedLive ? this.roundedBook : b);
        const col = aggregate(chartBooks, coin, px, t);
        if (this.depthOnly) col.archivedVenues = active.length;
        if (!this.closed) worker.postMessage({ kind: 'column', coin, col, scope: this.scope }, [col.bids.buffer as ArrayBuffer, col.asks.buffer as ArrayBuffer]);
      }
    }
    if (this.depthOnly) return;
    this.send({ kind: 'status', coin, venues, reference: this.reference });
    this.send({ kind: 'flow', coin, rows: this.flow.rows(now, first?.mid() ?? null), basisVenue: first?.venue ?? null,
      context: [...this.contexts.values()].filter(c => recent(c.at, now, 180_000) && (c.exchange === null || recent(c.exchange, now, 180_000))),
      capture: this.recorder.health, venues });
    this.send({ kind: 'depth', coin, quotes: active.map(b => ({
      venue: b.venue, t: b.t, bids: b.levels('bid').slice(0, 9), asks: b.levels('ask').slice(0, 9),
    })) });
    this.record(this.episodes.tick(now));
  }

  private quality() {
    this.updateSupplement(Date.now());
    const totals = this.volumes.totals(Date.now());
    const volume = [...totals.values()].reduce((sum, usd) => sum + usd, 0);
    const rows = VENUES.map(({ id }) => {
      const book = this.live(id, Date.now()) ? this.books.get(id)! : new VenueBook(id, { guess: false });
      return fromVolume(book, totals.get(book.venue) ?? 0, volume);
    });
    this.send({ kind: 'quality', coin: this.coin, rows });
  }

  private walls() {
    const now = Date.now();
    this.updateSupplement(now);
    for (const book of this.books.values()) {
      if (this.live(book.venue, now)) this.wallRegistry.sample(book.venue, book, now);
    }
    for (const event of this.wallRegistry.events()) this.episodes.onWall(event);
    this.send({ kind: 'walls', coin: this.coin, walls: this.wallRegistry.walls().filter(w => matchesScope(w.venue, this.scope)) });
    if (this.refreshDevice) this.device();
  }

  private record(rows: EpisodeRow[]) {
    for (const row of rows) if (row.status === 'closed') this.deviceRows.set(row.id, row);
    this.writes.push(...rows);
    if (rows.some(r => r.status === 'closed')) this.refreshDevice = true;
  }

  private persist() {
    if (!this.writes.length) return;
    const writes = this.writes.splice(0);
    void this.store?.putMany(writes).catch(() => { this.store = null; });
  }

  private device() {
    const now = Date.now();
    for (const [id, row] of this.deviceRows) if (row.close_ms < now - 28 * DAY) this.deviceRows.delete(id);
    const card = scorecardFromRows([...this.deviceRows.values()], now);
    this.refreshDevice = false;
    this.send({ kind: 'device', coin: this.coin, scorecard: card });
  }
}
