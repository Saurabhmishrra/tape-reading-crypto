// Run in web/ with: npm test -- --run test/qc-regression.test.ts
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import { rememberMarket } from '../src/data/markets';
import { ladderBins, TradedRing } from '../src/engine/ladder';
import { VENUES } from '../src/config';
import { OiHistory } from '../src/data/positioning';
import { CandleBuilder } from '../src/engine/candles';
import { TradeGate } from '../src/engine/freshness';
import * as hl from '../src/feeds/hyperliquid';
import type { BookMsg, FeedEvent } from '../src/feeds/types';
import { hyperliquidContext } from '../src/research/derivatives';
import { CaptureReplay } from '../src/research/replay';
import { MarketRecorder, captureSessions, readCapture } from '../src/research/storage';
import type { DerivativeContext } from '../src/research/types';
import type { Trade, VenueId } from '../src/types';

const start = 1_800_000_000_000;
function book(coin: string, price: number, size: number, n: number, t: number): BookMsg {
  const level = (px: number) => ({ px: String(px), sz: String(size), n });
  const raw = { channel: 'l2Book', data: { coin, time: t, levels: [[level(price)], [level(price * 1.01)]] } };
  const [event] = hl.parse(JSON.stringify(raw), { coin });
  if (event?.kind !== 'snapshot') throw new Error('Expected native snapshot');
  return event;
}

describe('capture persistence', () => {
  it('replays a native Hyperliquid snapshot after a stored capture round trip', async () => {
    const now = Date.now() - 1_000;
    const rec = new MarketRecorder('BTC');
    await rec.loaded;
    rec.setRecording(true);
    rec.checkpoint(now, () => []);
    rec.record({ at: now + 1, kind: 'book', book: book('BTC', 50_000, 3, 3, now + 1),
      clock: { received: now + 1, exchange: now + 1 } });
    await rec.close();
    const [session] = await captureSessions('BTC');
    expect(rec.health.events).toBe(2);
    const { events } = await readCapture(session!.session, now, now + 1);
    const replay = new CaptureReplay(events);
    replay.seek(now + 1);
    const at = replay.view('hyperliquid_perp', now + 1);
    expect(at.live).toBe(true);
    expect(at.book.bestBid()).toBe(50_000);
  });
});

function buildTicks(ticks: [number, number, number][]) {
  const gate = new TradeGate();
  const candles = new CandleBuilder();
  for (const [i, [offset, px, usd]] of ticks.entries()) {
    const trade: Trade = { venue: 'binance_perp', coin: 'BTC', t: start + offset, side: 'buy', id: String(i+1), px, usd };
    expect(gate.inspect(trade, start + Math.max(...ticks.map(t => t[0])))).toEqual({});
    candles.onTick(trade.t, trade.px, trade.usd);
  }
  return candles.raw();
}

describe('exchange-time candles', () => {
  it('keeps an accepted late print in its minute after the next minute has opened', () => {
    const bars = buildTicks([[59_000, 100, 10], [60_100, 101, 20], [59_900, 95, 30]]);
    expect(bars[0]).toEqual({ t: start, o: 100, h: 100, l: 95, c: 95, v: 40 });
  });
  it('uses the earliest exchange-time trade for the open inside a minute', () => {
    const bars = buildTicks([[1_500, 105, 10], [1_000, 100, 15]]);
    expect(bars[0]).toEqual({ t: start, o: 100, h: 105, l: 100, c: 105, v: 25 });
  });
});

describe('open interest coverage', () => {
  it('keeps coverage partial when a feed sends a missing numeric field', () => {
    const history = new OiHistory('BTC', undefined, start);
    const other: DerivativeContext[] = VENUES.filter(v => v.kind === 'perp' && v.id !== 'hyperliquid_perp')
      .map(v => ({ venue: v.id, at: start, exchange: null, mark: 100, oiBase: 10, funding: 0, intervalHours: 1 }));
    const absent = hyperliquidContext({ openInterest: null, markPx: '100', funding: '0' }, start);
    history.observe(absent ? [...other, absent] : other, start);
    expect.soft(history.view().missing).toContain('Hyperliquid perp');
    expect(history.view().history).toHaveLength(0);
  });
  it('still accepts a genuine zero position as an observed value', () => {
    expect(hyperliquidContext({ openInterest: '0', markPx: '100', funding: '0' }, start)?.oiBase).toBe(0);
  });
});

it('keeps venue-reported order counts when converting a 1,000-token contract', async () => {
  vi.stubGlobal('self', globalThis);
  try {
    const { Market } = await import('../src/worker/engine.worker');
    const now = Date.now();
    const market = new Market('PEPE', () => now, { coin: 'PEPE', oi: {}, oi_usd: 100_000_000, price: 0.00001,
      feeds: { hyperliquid_perp: { wire: 'kPEPE', units: 1000, scale: 1, linear: true } } });
    // Feed the same decoded event used by the socket callback, without opening any network connections.
    const worker = market as unknown as { events(items: FeedEvent[]): void; books: Map<VenueId, VenueBook> };
    worker.events([book('kPEPE', .01, 300, 3, now)]);
    const held = worker.books.get('hyperliquid_perp')!;
    expect(held.bestBid()).toBe(.00001);
    const sizes = held.orders('bid', .00001);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(300_000);
    expect(sizes).toHaveLength(3);
  } finally { vi.unstubAllGlobals(); }
});

it('places resting and executed size at the same price on the same ladder row', () => {
  const mid = 151.33, price = 151.25;
  rememberMarket({ coin: 'SOL', price: mid, feeds: {}, oi: {}, oi_usd: 100_000_000 });
  const held = new VenueBook('okx_perp');
  held.apply({ venue: 'okx_perp', kind: 'snapshot', coin: 'SOL', t: start, seq: 1,
    bids: [[price, 10]], asks: [[151.41, 5]] });
  expect(held.mid()).toBeCloseTo(mid, 10);
  const ladder = ladderBins([held], 'SOL', held.mid()!);
  const ring = new TradedRing(ladder.bin, () => start);
  ring.add({ venue: 'okx_perp', coin: 'SOL', t: start, side: 'sell', px: price, usd: price * 2 });
  const trades = ring.window('all', ladder.p0, start);
  const rowOf = (cells: number[]) => Number((ladder.p0 + cells.findIndex(v => v > 0) * ladder.bin).toFixed(2));
  expect([rowOf(ladder.bids), rowOf(trades.tradedSell)]).toEqual([price, price]);
});
