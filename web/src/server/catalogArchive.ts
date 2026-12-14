import { join } from 'node:path';
import { aggregate, binFor } from '../book/grid';
import { ArchiveBook } from './archiveBook';
import { VENUES } from '../config';
import { CvdSeries } from '../data/cvd';
import { isGraderCoin, loadMarketCatalog, MARKET_REFRESH_MS, rememberMarket, type MarketEntry } from '../data/markets';
import { bookClock, bookIsLive, TradeGate, type BookClock } from '../engine/freshness';
import { LaneBuckets } from '../engine/lanes';
import { pickReference } from '../engine/reference';
import type { FeedEvent } from '../feeds/types';
import type { VenueId } from '../types';
import { BookMinutes } from './bookMinutes';
import { CatalogFeeds } from './catalogFeeds';
import { CatalogStore } from './catalogStore';

const kinds = VENUES.map(v => v.kind);

/** One live book per subscribed venue and just enough flow for the next closed bucket. */
export class ArchiveMarket {
  private books = new Map<VenueId, ArchiveBook>();
  private clocks = new Map<VenueId, BookClock>();
  private gate = new TradeGate();
  private lanes: LaneBuckets;
  private flow = new CvdSeries(5000, 15_000);
  private lastFlow = -Infinity;
  private lastSample = -Infinity;
  private minutes: BookMinutes;

  constructor(readonly coin: string, private db: CatalogStore, private clock = Date.now) {
    this.minutes = new BookMinutes((row, bin) => db.minute(coin, row, bin));
    this.lanes = new LaneBuckets(clock);
  }

  disconnect(venue: VenueId) {
    this.books.delete(venue);
    this.clocks.delete(venue);
  }

  event(e: FeedEvent) {
    if (e.coin !== this.coin) return false;
    const at = this.clock();
    if (e.kind === 'trade') {
      if (!this.gate.inspect(e, at).drop) this.lanes.add(e);
      return false;
    }
    if (e.kind === 'liquidation') return false;
    const clock = bookClock(e, at);
    const prior = this.clocks.get(e.venue);
    if (e.kind === 'snapshot' && (!clock || (clock.exchange ?? 0) < (prior?.exchange ?? 0))) return false;
    const book = this.books.get(e.venue) ?? new ArchiveBook(e.venue);
    const status = clock ? book.apply(e) : 'gap';
    if (status === 'gap') {
      this.disconnect(e.venue);
      return e.kind === 'delta'; // re-subscribe for a fresh snapshot
    }
    if (status === 'ok' && clock) {
      this.books.set(e.venue, book);
      this.clocks.set(e.venue, clock);
    }
    return false;
  }

  sample(now: number) {
    const t = Math.floor(now / 1000) * 1000;
    if (t <= this.lastSample) return;
    this.lastSample = t;
    this.flow.addLanes(this.lanes.drain(now), kinds);
    const flow = this.flow.toJSON();
    for (let i = 0; i < flow.keys.length; i++) {
      const key = flow.keys[i]!;
      if (key <= this.lastFlow || key + flow.bucketMs > (flow.end ?? 0)) continue;
      const mask = flow.coverage[i];
      // A zero mask after the first trade makes the chart show a gap during silence.
      if (mask == null || (!mask && !Number.isFinite(this.lastFlow))) continue;
      this.db.flow(this.coin, key, flow.perp[i]!, flow.spot[i]!, mask, this.lastFlow + flow.bucketMs !== key);
      this.lastFlow = key;
    }
    const active = [...this.books.values()].filter(b => b.ready && bookIsLive(this.clocks.get(b.venue), now));
    const ref = pickReference(new Set(active.map(b => b.venue)));
    const mid = (active.find(b => b.venue === ref) ?? active[0])?.mid();
    if (!mid || mid / binFor(this.coin) > 40_000) return;
    const col = aggregate(active, this.coin, mid, t);
    col.archivedVenues = active.length;
    this.db.second(this.coin, col);
    this.minutes.add(col);
  }
}

export function startCatalog(dir: string | undefined, venues: ReadonlySet<VenueId>) {
  const db = new CatalogStore(dir ? join(dir, 'catalog.sqlite3') : '');
  const markets = new Map<string, ArchiveMarket>();
  const feeds = new CatalogFeeds({
    event: e => markets.get(e.coin)?.event(e) ?? false,
    disconnect: (coin, venue) => markets.get(coin)?.disconnect(venue),
  }, venues);
  let stopped = false, stamp = 0;
  let retry: ReturnType<typeof setTimeout>;
  async function refresh() {
    let delay = MARKET_REFRESH_MS;
    try {
      const catalog = await loadMarketCatalog(fetch, process.env.DEPTH_CATALOG);
      if (stopped || catalog.generated_ms <= stamp) return;
      const entries: MarketEntry[] = catalog.markets.filter(m => !isGraderCoin(m.coin));
      const selected = new Set(entries.map(m => m.coin));
      for (const coin of markets.keys()) if (!selected.has(coin)) markets.delete(coin);
      for (const m of entries) {
        rememberMarket(m);
        if (!markets.has(m.coin)) markets.set(m.coin, new ArchiveMarket(m.coin, db));
      }
      feeds.update(entries);
      stamp = catalog.generated_ms;
      console.log('Recording catalog depth and CVD for', markets.size, 'markets');
    } catch (err) {
      console.error('Keeping last catalog', err);
      delay = 30_000;
    } finally {
      if (!stopped) retry = setTimeout(refresh, delay);
    }
  }
  void refresh();
  // A 1 s timer slowly drifts across boundaries, skipping whole columns even on a healthy host.
  let sampled = -1;
  const timer = setInterval(() => {
    const now = Date.now(), second = Math.floor(now / 1000);
    if (second <= sampled) return;
    sampled = second;
    try { db.sample(now, () => { for (const market of markets.values()) market.sample(now); }); }
    catch (err) { console.error('Catalog sample failed', err); }
  }, 250);
  return {
    has: (coin: string) => markets.has(coin),
    payload: db.payload.bind(db),
    close() { stopped = true; clearInterval(timer); clearTimeout(retry); feeds.close(); db.close(); },
  };
}
