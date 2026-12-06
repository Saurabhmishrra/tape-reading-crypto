import { VENUES } from '../config';
import type { Coin, EpisodeRow, Liq, Trade, VenueId } from '../types';
import * as binance from '../feeds/binance';
import * as bybit from '../feeds/bybit';
import * as coinbase from '../feeds/coinbase';
import * as hyperliquid from '../feeds/hyperliquid';
import * as okx from '../feeds/okx';
import { ReconnectingSocket } from '../feeds/socket';
import { decode, type BookMsg, type FeedEvent } from '../feeds/types';
import { VenueBook } from '../book/venueBook';
import { aggregate } from '../book/grid';
import { CandleBuilder, fetchKlines } from '../engine/candles';
import { ColumnScheduler } from '../engine/columns';
import { fromVolume, HourlyVolume } from '../quality/metrics';
import { WallRegistry } from '../walls/wallRegistry';
import { PrintEpisodes } from '../grade/printEpisodes';
import { DeviceStorage } from '../grade/storage';
import { scorecardFromRows } from '../grade/stats';
import type { FeedStatus, WorkerIn, WorkerOut } from './protocol';

const PRINT_FLOOR = { BTC: 100_000, ETH: 50_000 };
const MAX_AGE = 23 * 60 * 60_000;
const DAY = 24 * 60 * 60_000;
const STALE_BOOK = 15_000;

const worker = self as unknown as {
  onmessage: (event: MessageEvent<WorkerIn>) => void;
  postMessage(message: WorkerOut, transfer?: Transferable[]): void;
};
let current: Market | null = null;
worker.onmessage = ({ data }: MessageEvent<WorkerIn>) => {
  if (data.kind === 'levels') return;
  current?.close();
  current = new Market(data.coin);
  current.start();
};

class Market {
  private books = new Map(VENUES.map(v => [v.id, new VenueBook(v.id)]));
  private received = new Map<VenueId, number>();
  private gaps = new Set<VenueId>();
  private sockets: ReconnectingSocket[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private closed = false;
  private time = new ColumnScheduler();
  private history = new CandleBuilder();
  private volumes = new HourlyVolume();
  private wallRegistry: WallRegistry;
  private episodes: PrintEpisodes;
  private store: DeviceStorage | null = null;
  private deviceRows = new Map<string, EpisodeRow>();
  private latest: Trade | null = null;
  private candleDirty = false;
  private tape: Trade[] = [];
  private prints: Trade[] = [];
  private liqs: Liq[] = [];
  private writes: EpisodeRow[] = [];
  private refreshDevice = true;
  private okxScale: number;
  private okxExtra: BookMsg | null = null;

  constructor(readonly coin: Coin) {
    this.wallRegistry = new WallRegistry(coin);
    this.episodes = new PrintEpisodes(coin);
    this.okxScale = okx.fallback[coin];
  }

  start() {
    const { coin } = this;
    this.openBinance('binance_perp');
    this.openBinance('binance_spot');
    this.openOther('bybit_perp', bybit.urls(), ws => bybit.subscribe(ws, coin),
      raw => bybit.parse(raw, { coin }), 20_000, () => '{"op":"ping"}');
    this.openOther('okx_perp', okx.urls(), ws => okx.subscribe(ws, coin),
      raw => okx.parse(raw, { coin, scale: this.okxScale }), 20_000, () => 'ping');
    this.openOther('hyperliquid_perp', hyperliquid.urls(), ws => hyperliquid.subscribe(ws, coin),
      raw => hyperliquid.parse(raw, { coin }), 30_000, () => '{"method":"ping"}');
    let useRest = false;
    this.openOther('coinbase_spot', coinbase.urls(), ws => coinbase.subscribe(ws, coin, !useRest), raw => {
      if (decode(raw)?.type === 'error') useRest = true;
      return coinbase.parse(raw, { coin });
    });

    const readCoinbase = () => {
      if (this.books.get('coinbase_spot')!.ready && !useRest) return;
      void coinbase.fetchSnapshot(coin).then(book => {
        if (this.closed || this.books.get('coinbase_spot')!.ready && !useRest) return;
        this.events([book]);
      }).catch(() => {});
    };
    this.every(readCoinbase, 10_000);
    void okx.multiplier(coin).then(scale => {
      if (this.closed || scale === this.okxScale) return;
      this.okxScale = scale;
      this.clear('okx_perp');
      this.okxExtra = null;
      this.okxSocket?.reconnect();
    }).catch(() => {});
    const fillOkx = () => {
      void okx.fullBook(coin, this.okxScale).then(snapshot => {
        if (!this.closed) this.okxExtra = snapshot;
      }).catch(() => {});
    };
    fillOkx();
    this.every(fillOkx, 60_000);
    void fetchKlines(coin, '1m', 1500).then(candles => {
      if (this.closed) return;
      this.history.seed(candles);
      this.candleDirty = true;
    }).catch(() => {});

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
    this.every(() => this.column(), 1000);
    this.every(() => this.quality(), 2000);
    this.every(() => this.walls(), 5000);
    this.every(() => this.device(), 60_000);
    this.device();
  }

  private okxSocket: ReconnectingSocket | null = null;

  close() {
    this.closed = true;
    this.timers.forEach(clearInterval);
    this.sockets.forEach(socket => socket.close());
    this.persist();
  }

  private every(fn: () => void, ms: number) {
    this.timers.push(setInterval(fn, ms));
  }

  private send(message: WorkerOut) {
    if (!this.closed) worker.postMessage(message);
  }

  private openBinance(venue: binance.BinanceVenue) {
    const coin = this.coin, endpoint = binance.urls(coin, venue);
    const context = { coin, venue };
    this.sockets.push(new ReconnectingSocket(endpoint.trades, {
      onMessage: raw => this.events(binance.parse(raw, context)), maxAgeMs: MAX_AGE,
    }));
    const book = this.books.get(venue)!;
    let buffer: BookMsg[] = [], revision = 0, readyAt = 0, connected = false, fetching = false;
    const sync = () => {
      if (fetching || !connected || this.closed) return;
      fetching = true;
      const generation = revision;
      const settled = () => { if (revision === generation) fetching = false; };
      void binance.fetchSnapshot(coin, venue).then(snapshot => {
        if (this.closed || generation !== revision) return;
        this.events([snapshot]);
        const pending = buffer;
        buffer = [];
        for (const msg of pending) {
          if (book.needsSnapshot) break;
          this.events([msg]);
        }
        readyAt = Date.now() + 1000;
      }).catch(() => {
        if (generation === revision) readyAt = Date.now() + 3000;
      }).finally(settled);
    };
    this.sockets.push(new ReconnectingSocket(endpoint.book, {
      maxAgeMs: MAX_AGE,
      onOpen: () => { connected = true; sync(); },
      onStatus: state => {
        if (state === 'down') {
          connected = false;
          fetching = false;
          revision++;
          readyAt = 0;
          buffer = [];
          this.clear(venue);
        }
      },
      onMessage: raw => {
        for (const event of binance.parse(raw, context)) {
          if (event.kind !== 'delta') continue;
          if (book.needsSnapshot) {
            if (buffer.length >= 1000) buffer = [];
            buffer.push(event);
            if (Date.now() >= readyAt) sync();
          } else {
            this.events([event]);
            if (book.needsSnapshot) {
              buffer.push(event);
              if (Date.now() >= readyAt) sync();
            }
          }
        }
      },
    }));
    this.every(() => { if (book.needsSnapshot && Date.now() >= readyAt) sync(); }, 1000);
  }

  private openOther(venue: VenueId, url: string, onOpen: (ws: WebSocket) => void,
                    parse: (raw: string) => FeedEvent[], pingMs?: number, ping?: () => string) {
    const socket = new ReconnectingSocket(url, {
      onOpen, pingMs, ping,
      onMessage: raw => {
        if (this.events(parse(raw))) socket.reconnect();
      },
      onStatus: state => { if (state === 'down') this.clear(venue); },
    });
    if (venue === 'okx_perp') this.okxSocket = socket;
    this.sockets.push(socket);
  }

  private clear(venue: VenueId) {
    if (this.closed) return;
    if (this.received.has(venue)) this.gaps.add(venue);
    this.books.get(venue)!.clear();
    this.wallRegistry.clear(venue);
    if (venue === 'okx_perp') this.okxExtra = null;
  }

  private events(items: FeedEvent[]) {
    if (this.closed) return false;
    let gap = false;
    for (const event of items) {
      if (event.coin !== this.coin) continue;
      if (event.kind === 'trade') this.onTrade(event);
      else if (event.kind === 'liquidation') {
        this.liqs.push(event);
        if (this.liqs.length > 1000) this.liqs.shift();
      } else {
        const book = this.books.get(event.venue)!;
        const result = book.apply(event);
        if (result === 'gap') {
          this.clear(event.venue);
          this.gaps.add(event.venue);
          gap = true;
        } else if (result === 'ok' && book.ready) {
          this.gaps.delete(event.venue);
          this.received.set(event.venue, Date.now());
        }
      }
    }
    return gap;
  }

  private onTrade(event: Trade) {
    this.tape.push(event);
    if (this.tape.length > 200) this.tape.shift();
    this.volumes.add(event);
    this.wallRegistry.onTrade(event);
    if (event.usd >= PRINT_FLOOR[this.coin]) {
      this.prints.push(event);
      if (this.prints.length > 1000) this.prints.shift();
    }
    if (event.venue !== 'binance_perp') return;
    if (Date.now() - event.t > 10_000) return;
    if (!this.latest || event.t >= this.latest.t) this.latest = event;
    this.history.onTick(event.t, event.px, event.usd);
    this.candleDirty = true;
    this.record(this.episodes.onPrice(event.px, event.t, this.wallRegistry.walls()));
    this.writes.push(...this.episodes.takeOpened());
  }

  private flush() {
    const coin = this.coin;
    if (this.tape.length) this.send({ kind: 'tape', coin, items: this.tape.splice(0) });
    if (this.prints.length) this.send({ kind: 'prints', coin, items: this.prints.splice(0) });
    if (this.liqs.length) this.send({ kind: 'liqs', coin, items: this.liqs.splice(0) });
    if (this.candleDirty) {
      this.send({ kind: 'candles', coin, candles: this.history.candles().slice(-300) });
      this.candleDirty = false;
    }
    this.persist();
  }

  private column() {
    const now = Date.now(), coin = this.coin, t = Math.floor(now / 1000) * 1000;
    const next = this.time.tick(now);
    if (next === 'skip') return;
    if (typeof next !== 'string') this.send({ kind: 'gap', coin, range: next.gap });
    const venues: FeedStatus[] = VENUES.map(({ id }) => {
      const received = this.received.get(id);
      const lagMs = received == null ? null : now - received;
      if (lagMs !== null && lagMs > STALE_BOOK && this.books.get(id)!.ready) {
        const book = this.books.get(id)!;
        // An idle but connected Bybit/OKX book usually emits a heartbeat snapshot or delta.
        if (lagMs > 30_000) book.extend(null);
        this.wallRegistry.clear(id);
      }
      return { id, lagMs, state: this.books.get(id)!.ready && lagMs !== null && lagMs <= STALE_BOOK ? 'up'
        : this.gaps.has(id) || lagMs !== null && lagMs <= 60_000 ? 'gap' : 'down' };
    });
    const active = venues.filter(v => v.state === 'up').map(v => this.books.get(v.id)!);
    const okBook = active.find(b => b.venue === 'okx_perp');
    if (okBook && this.okxExtra && now - this.okxExtra.t <= 90_000) okBook.extend(this.okxExtra);
    const reference = this.latest && now - this.latest.t <= STALE_BOOK ? this.latest : null;
    const first = active.find(b => b.venue === 'binance_perp') ?? active[0];
    const px = reference?.px ?? first?.mid();
    if (px) {
      this.send({ kind: 'tick', coin, t, px, venue: reference?.venue ?? first!.venue });
      if (active.length) {
        const col = aggregate(active, coin, px, t);
        if (!this.closed) worker.postMessage({ kind: 'column', coin, col }, [col.bids.buffer as ArrayBuffer, col.asks.buffer as ArrayBuffer]);
      }
    }
    this.send({ kind: 'status', coin, venues });
    this.send({ kind: 'depth', coin, quotes: active.map(b => ({
      venue: b.venue, t: b.t, bids: b.levels('bid').slice(0, 9), asks: b.levels('ask').slice(0, 9),
    })) });
    this.record(this.episodes.tick(now));
  }

  private quality() {
    const totals = this.volumes.totals(Date.now());
    const volume = [...totals.values()].reduce((sum, usd) => sum + usd, 0);
    const rows = VENUES.map(({ id }) => {
      const book = Date.now() - (this.received.get(id) ?? 0) <= STALE_BOOK ? this.books.get(id)! : new VenueBook(id);
      return fromVolume(book, totals.get(book.venue) ?? 0, volume);
    });
    this.send({ kind: 'quality', coin: this.coin, rows });
  }

  private walls() {
    const now = Date.now();
    for (const book of this.books.values()) {
      if (now - (this.received.get(book.venue) ?? 0) <= STALE_BOOK) this.wallRegistry.sample(book.venue, book, now);
    }
    for (const event of this.wallRegistry.events()) this.episodes.onWall(event);
    this.send({ kind: 'walls', coin: this.coin, walls: this.wallRegistry.walls() });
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
