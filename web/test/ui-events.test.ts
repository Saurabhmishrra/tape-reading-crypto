import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SweepDetector } from '../src/engine/sweeps';
import { LaneBuckets } from '../src/engine/lanes';
import { PaceMeter } from '../src/engine/pace';
import { LADDER_HALF, ORDER_HALF, ladderBins, TradedRing } from '../src/engine/ladder';
import type { PaceMeter as PaceMeterT } from '../src/engine/pace';
import { VenueBook } from '../src/book/venueBook';
import { aggregate } from '../src/book/grid';
import { VENUES } from '../src/config';
import type { Candle, Trade, VenueId } from '../src/types';

const tr = (venue: VenueId, t: number, usd: number, side: 'buy' | 'sell' = 'buy', px = 100_000): Trade =>
  ({ venue, coin: 'BTC', t, px, usd, side });

describe('SweepDetector', () => {
  const G = 601; // start + 100 + 500 grace, then one more ms
  it('a two-venue walk in 100 ms emits once after the grace', () => {
    const d = new SweepDetector('BTC');
    expect(d.add(tr('bybit_perp', 1000, 100_000, 'buy', 100_000))).toBeNull();
    d.add(tr('binance_perp', 1060, 150_000, 'buy', 100_020));
    d.add(tr('binance_perp', 1100, 10, 'buy', 100_030)); // start + 100 is inside
    d.add(tr('binance_perp', 1101, 10)); // outside: its own cluster
    expect(d.flush(1000 + G - 1)).toEqual([]);
    const [s, ...rest] = d.flush(1000 + G);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ t: 1000, side: 'buy', usd: 250_010, prints: 3, pxFrom: 100_020, pxTo: 100_030 }); // R34: one venue's own move (binance_perp, first non-USD in lane order)
    expect(s!.venues).toEqual(['binance_perp', 'bybit_perp']); // VENUES order
    expect(d.flush(5000)).toEqual([]);
    expect(d.flush(9000)).toEqual([]);
  });
  it('requires both sufficient volume and an actual walk on one book', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('binance_perp', 0, 100_000));
    d.add(tr('binance_perp', 1, 50_000, 'buy', 100_010));
    d.add(tr('okx_perp', 10, 99_000));
    expect(d.flush(700)).toEqual([]);
    d.add(tr('binance_perp', 1000, 1_000_000));
    expect(d.flush(1700)).toEqual([]);
    d.add(tr('binance_perp', 2000, 800_000));
    d.add(tr('binance_perp', 2020, 200_000));
    expect(d.flush(2700)).toEqual([]);
    d.add(tr('binance_perp', 3000, 600_000));
    d.add(tr('binance_perp', 3020, 400_000, 'buy', 99_990));
    expect(d.flush(3700)).toEqual([]);
    d.add(tr('binance_perp', 4000, 500_000));
    d.add(tr('binance_perp', 4020, 500_000, 'buy', 100_010));
    expect(d.flush(4700)).toMatchObject([{ usd: 1_000_000, venues: ['binance_perp'], prints: 2 }]);
    expect(d.flush(5700)).toEqual([]);
  });
  it('ETH thresholds, sell pxTo is the lowest price, and sides do not mix', () => {
    const d = new SweepDetector('ETH');
    d.add({ ...tr('binance_perp', 0, 60_000, 'sell', 3000), coin: 'ETH' });
    d.add({ ...tr('okx_perp', 20, 30_000, 'sell', 2990), coin: 'ETH' });
    d.add({ ...tr('binance_perp', 30, 900_000, 'buy', 3001), coin: 'ETH' });
    d.add({ ...tr('binance_perp', 40, 10_000, 'sell', 2995), coin: 'ETH' });
    expect(d.flush(700)).toMatchObject([{ side: 'sell', pxFrom: 3000, pxTo: 2995, usd: 100_000 }]);
  });
  it('R34: venue price offsets are not movement; the range comes from one venue', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('coinbase_spot', 0, 400_000, 'buy', 100_200));
    d.add(tr('binance_perp', 10, 400_000, 'buy', 100_000));
    expect(d.flush(700)).toEqual([]);
    const e = new SweepDetector('BTC');
    e.add(tr('binance_perp', 0, 300_000, 'buy', 100_000));
    e.add(tr('binance_perp', 20, 300_000, 'buy', 100_030));
    e.add(tr('okx_perp', 10, 300_000, 'buy', 99_990));
    expect(e.flush(700)[0]).toMatchObject({ pxFrom: 100_000, pxTo: 100_030 });
  });
  it('(a) a slow venue print stamped inside the window still joins after a flush has passed 1200', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('binance_perp', 1000, 100_000));
    d.add(tr('binance_perp', 1010, 50_000, 'buy', 100_005));
    expect(d.flush(1200)).toEqual([]); // still inside the grace
    d.add(tr('coinbase_spot', 1050, 150_000)); // arrives locally at ~1300
    expect(d.flush(1300)).toEqual([]);
    const out = d.flush(1601);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ t: 1000, usd: 300_000, prints: 3, venues: ['binance_perp', 'coinbase_spot'] });
  });
  it('(b) a fast venue print stamped 1150 arriving first does not split the 1000/1050 cluster', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('binance_perp', 1000, 100_000));
    d.add(tr('binance_perp', 1010, 50_000, 'buy', 100_005));
    d.add(tr('okx_perp', 1150, 1)); // later cluster
    d.add(tr('coinbase_spot', 1050, 150_000));
    const out = d.flush(1800);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ t: 1000, prints: 3, usd: 300_000 });
  });
  it('(c) an earlier-stamped print is never merged into a later window', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('okx_perp', 5000, 1_000_000, 'buy', 100_010));
    d.add(tr('binance_perp', 4000, 1_000_000, 'buy', 100_000)); // stamped 1 s before
    d.add(tr('okx_perp', 5030, 50_000, 'buy', 100_030));
    d.add(tr('binance_perp', 4020, 50_000, 'buy', 100_020));
    const out = d.flush(7000);
    expect(out.map(s => [s.t, s.prints, s.venues])).toEqual([[4000, 2, ['binance_perp']], [5000, 2, ['okx_perp']]]);
    expect(out.map(s => s.pxTo)).toEqual([100_020, 100_030]);
  });
  it('(d) is emitted exactly once across repeated flushes', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('binance_perp', 1000, 2_000_000));
    d.add(tr('binance_perp', 1001, 50_000, 'buy', 100_005));
    expect(d.flush(1700)).toHaveLength(1);
    for (const now of [1800, 2000, 3000, 9000]) expect(d.flush(now)).toEqual([]);
  });
  it('keeps volume during bursts and rejects trades in a finalized cluster', () => {
    const d = new SweepDetector('BTC');
    for (let i = 0; i < 3000; i++) d.add(tr(i % 2 ? 'binance_perp' : 'okx_perp', 1000 + i % 100, 100, 'buy', 100_000 + i % 100));
    expect(d.flush(1601)).toMatchObject([{ t: 1000, usd: 300_000, prints: 3000 }]);
    d.add(tr('binance_perp', 1030, 2_000_000));
    d.add(tr('binance_perp', 1040, 50_000, 'buy', 100_010));
    expect(d.flush(1700)).toEqual([]);
    d.add(tr('okx_perp', 1101, 2_000_000));
    d.add(tr('okx_perp', 1102, 50_000, 'buy', 100_010));
    expect(d.flush(1900)).toHaveLength(1);
  });

  it('bounds the timestamp buckets when no drain occurs', () => {
    const d = new SweepDetector('BTC');
    for (let i = 0; i < 60_000; i++) d.add(tr('binance_perp', 10_000 + i, 1));
    const buckets = (d as unknown as { buckets: { buy: Map<number, unknown> } }).buckets.buy;
    expect(buckets.size).toBeLessThanOrEqual(8000);
    d.flush(90_000);
    expect(buckets.size).toBe(0);
  });
});

describe('LaneBuckets', () => {
  const ix = (id: VenueId) => VENUES.findIndex(v => v.id === id), V = VENUES.length;
  it('aligns to 250 ms, uses VENUES order, returns completed buckets only and drains once', () => {
    let now = 10_000;
    const l = new LaneBuckets(() => now);
    l.add(tr('binance_perp', 10_000, 5)); l.add(tr('coinbase_spot', 10_249, 7, 'sell'));
    l.add(tr('binance_perp', 10_250, 11));
    now = 10_400;
    const a = l.drain(now);
    expect([a.t0, a.dt, a.n, a.buy.length, a.sell.length]).toEqual([10_000, 250, 1, V, V]);
    expect(a.buy[ix('binance_perp')]).toBe(5);
    expect(a.sell[ix('coinbase_spot')]).toBe(7);
    now = 10_900;
    const b = l.drain(now);
    expect([b.t0, b.n]).toEqual([10_250, 2]);
    expect(b.buy[0 * V + ix('binance_perp')]).toBe(11);
    expect(l.drain(now).n).toBe(0);
  });
  it('late trades go to the oldest undrained bucket, far-future trades to the current one, small ones count', () => {
    let now = 20_000;
    const l = new LaneBuckets(() => now);
    l.drain(now);
    now = 20_600;
    l.add(tr('okx_perp', 5_000, 1)); // late
    l.add(tr('okx_perp', 99_000, 2)); // > 2 s ahead: current bucket 20_500
    now = 20_700;
    const c = l.drain(now);
    expect([c.t0, c.n]).toEqual([20_000, 2]);
    expect(c.buy[ix('okx_perp')]).toBe(1);
    expect(c.buy.reduce((a, b) => a + b, 0)).toBe(1); // the 20_500 bucket is not complete until 20_750
    now = 21_000;
    expect(l.drain(now).buy[ix('okx_perp')]).toBe(2);
  });
  it('is bounded when never drained', () => {
    let now = 0;
    const l = new LaneBuckets(() => now);
    for (let i = 0; i < 4000; i++) { now = i * 250; l.add(tr('binance_perp', now, 1)); }
    expect((l as unknown as { buckets: Map<number, unknown> }).buckets.size).toBeLessThanOrEqual(11);
    const d = l.drain(now);
    expect(d.n).toBeLessThanOrEqual(9);
    expect(d.buy.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3990 - 1); // folded, not dropped
  });
});

describe('PaceMeter', () => {
  const hour = 3_600_000, wed = Date.UTC(2026, 11, 2, 14); // Wednesday 14:00 UTC
  const candles = (): Candle[] => {
    const out: Candle[] = [];
    for (let i = 1; i <= 30 * 24; i++) {
      const t = wed - i * hour; // keep every hour; Wed 14:00 values: 6e6, 12e6, 60e6, 18e6 -> median 15e6
      out.push({ t, o: 1, h: 1, l: 1, c: 1, v: t % (7 * 24 * hour) === wed % (7 * 24 * hour) ? [6e6, 12e6, 60e6, 18e6][(i / 168 | 0) % 4]! : 1 });
    }
    return out;
  };
  it('usual is the median of the same hour of the week, per minute; null without a baseline', () => {
    const p = new PaceMeter(() => wed);
    expect(p.usualPerMin(wed)).toBeNull();
    p.setUsual(candles());
    expect(p.usualPerMin(wed + 10 * 60_000)).toBeCloseTo(15e6 / 60);
    expect(p.usualPerMin(wed + 1 * hour)).toBeCloseTo(1 / 60); // Wed 15:00 hours are all 1
    p.setUsual([]);
    expect(p.usualPerMin(wed)).toBeNull();
  });
  it('live: null before a minute, divides by elapsed minutes in the first 5, then by 5', () => {
    const start = wed + 5000;
    let now = start;
    const p = new PaceMeter(() => now);
    p.setUsual([{ t: wed - 168 * hour, o: 1, h: 1, l: 1, c: 1, v: 6_000_000 }]); // usual 100K/min
    p.add(tr('binance_perp', start + 1000, 600_000));
    now = start + 30_000;
    expect(p.livePerMin(now)).toBeNull();
    expect(p.ratio(now)).toBeNull();
    now = start + 120_000;
    expect(p.livePerMin(now)).toBeCloseTo(300_000);
    expect(p.ratio(now)).toBeCloseTo(3);
    now = start + 10 * 60_000; // trade aged out of the window
    expect(p.livePerMin(now)).toBe(0);
    p.reset(now);
    expect(p.livePerMin(now + 30_000)).toBeNull();
  });
  it('ratio is null when there is no baseline', () => {
    let now = wed;
    const p = new PaceMeter(() => now);
    p.add(tr('binance_perp', now + 1000, 1e6));
    now += 2 * 60_000;
    expect(p.livePerMin(now)).toBeGreaterThan(0);
    expect(p.ratio(now)).toBeNull();
  });
  it('keeps at most about 5 minutes of per-second sums', () => {
    let now = wed;
    const p = new PaceMeter(() => now);
    for (let i = 0; i < 3000; i++) { now = wed + i * 1000; p.add(tr('binance_perp', now, 1)); }
    expect((p as unknown as { sums: Map<number, number> }).sums.size).toBeLessThanOrEqual(306);
  });
});

describe('ladder', () => {
  const book = (venue: VenueId, bids: [number, number][], asks: [number, number][]) => {
    const b = new VenueBook(venue);
    b.apply({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1, bids, asks } as never);
    return b;
  };
  it('bins ±40 around mid, USD per bin, and all-venue sum matches the heat grid', () => {
    const a = book('okx_perp', [[99_995, 1], [99_981, 2]], [[100_005, 1]]);
    const b = book('bybit_perp', [[99_996, 1]], [[100_006, 3]]);
    const mid = 100_000, L = ladderBins([a, b], 'BTC', mid);
    expect(L.bin).toBe(10);
    expect(L.p0).toBe(100_000 - 400);
    expect(L.bids).toHaveLength(81);
    expect(L.bids[Math.floor((99_995 - L.p0) / 10)]).toBeCloseTo(99_995 + 99_996);
    expect(L.asks[Math.floor((100_005 - L.p0) / 10)]).toBeCloseTo(100_005 + 3 * 100_006);
    expect(ladderBins([a], 'BTC', mid).bids[Math.floor((99_995 - L.p0) / 10)]).toBeCloseTo(99_995);
    // The same totals the heat grid would hold for the in-range bins
    const col = aggregate([a, b], 'BTC', mid, 0);
    const sum = (xs: ArrayLike<number>) => Array.from(xs).reduce((s, x) => s + x, 0);
    expect(sum(L.bids)).toBeCloseTo(sum(col.bids), 0);
    expect(sum(L.asks)).toBeCloseTo(sum(col.asks), 0);
  });
  it('orders: the largest guessed orders per bin, sorted by USD, with the venue index, since and early', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const a = book('okx_perp', [[99_995, 1]], [[100_005, 1]]);
    const b = book('bybit_perp', [[99_996, 3]], [[100_006, 1]]);
    const L = ladderBins([a, b], 'BTC', 100_000), o = L.orders!;
    expect(o.lo).toBe(LADDER_HALF - ORDER_HALF);
    expect(o.bids).toHaveLength(2 * ORDER_HALF + 1);
    const i = Math.floor((99_995 - L.p0) / 10);
    const cell = o.bids[i - o.lo]!;
    expect(cell.top).toEqual([
      [3 * 99_996, VENUES.findIndex(v => v.id === 'bybit_perp'), 1_700_000_000_000, true],
      [99_995, VENUES.findIndex(v => v.id === 'okx_perp'), 1_700_000_000_000, true],
    ]);
    expect(cell.rest).toBe(0);
    expect(o.asks[Math.floor((100_005 - L.p0) / 10) - o.lo]!.top).toHaveLength(2);
    expect(o.bids[0]).toBeNull();
    vi.useRealTimers();
  });
  it('orders: rest is the bin total minus the kept top 12', () => {
    const bids: [number, number][] = [];
    for (let k = 0; k < 15; k++) bids.push([99_990 + k * 0.6, 1 + k * 0.1]);
    const a = book('okx_perp', bids, [[100_005, 1]]);
    const L = ladderBins([a], 'BTC', 100_000);
    const i = Math.floor((99_990 - L.p0) / 10) - L.orders!.lo;
    const cell = L.orders!.bids[i]!;
    expect(cell.top).toHaveLength(12);
    const keptSum = cell.top.reduce((s, [u]) => s + u, 0);
    const total = L.bids[i + L.orders!.lo]!;
    expect(Math.abs(cell.rest - (total - keptSum)) / total).toBeLessThan(1e-6);
    expect(cell.rest).toBeGreaterThan(0);
    for (let k = 1; k < cell.top.length; k++) expect(cell.top[k - 1]![0]).toBeGreaterThanOrEqual(cell.top[k]![0]);
  });
  it('orders: a bin more than 15 away from the mid bin has no detail, and bids/asks still sum it', () => {
    const a = book('okx_perp', [[99_995, 1], [99_800, 2]], [[100_005, 1]]);
    const L = ladderBins([a], 'BTC', 100_000);
    const far = Math.floor((99_800 - L.p0) / 10);
    expect(far).toBeLessThan(L.orders!.lo);
    expect(L.bids[far]).toBeCloseTo(2 * 99_800);
    const nearFar = Math.floor((99_855 - L.p0) / 10); // 15 bins below mid's bin: still detailed
    expect(nearFar).toBe(LADDER_HALF - ORDER_HALF);
  });
  it('orders: an OKX supplement level inside the window is one order with the okx_perp index', () => {
    const a = book('okx_perp', [[99_995, 1]], [[100_005, 1]]);
    a.extend({ kind: 'snapshot', venue: 'okx_perp', coin: 'BTC', t: 1, seq: 1, bids: [[99_900, 7]], asks: [[100_150, 8]] } as never);
    const L = ladderBins([a], 'BTC', 100_000), o = L.orders!;
    const okx = VENUES.findIndex(v => v.id === 'okx_perp');
    expect(o.bids[Math.floor((99_900 - L.p0) / 10) - o.lo]!.top).toEqual([[7 * 99_900, okx, null, false]]);
    expect(o.asks[Math.floor((100_150 - L.p0) / 10) - o.lo]!.top).toEqual([[8 * 100_150, okx, null, false]]);
  });
  it('orders: no books gives all-null arrays and does not throw', () => {
    const L = ladderBins([], 'BTC', 100_000);
    expect(L.orders!.bids.every(x => x === null)).toBe(true);
    expect(L.orders!.asks.every(x => x === null)).toBe(true);
    expect(L.bids.every(x => x === 0)).toBe(true);
  });
  it('ETH uses the $0.5 bin', () => {
    expect(ladderBins([], 'ETH', 3000.2).bin).toBe(0.5);
  });
  it('traded-here: 5-minute taker buy and sell per bin, per venue or all, and it ages out', () => {
    let now = 1_000_000_000;
    const ring = new TradedRing(10, () => now);
    const p0 = 100_000 - 400;
    ring.add(tr('okx_perp', now - 1000, 30, 'buy', 99_995));
    ring.add(tr('bybit_perp', now - 2000, 20, 'sell', 99_996));
    ring.add(tr('bybit_perp', now - 3000, 5, 'buy', 99_000)); // out of range
    const i = Math.floor((99_995 - p0) / 10);
    const all = ring.window('all', p0, now);
    expect(all.tradedBuy).toHaveLength(81);
    expect([all.tradedBuy[i], all.tradedSell[i]]).toEqual([30, 20]);
    expect(ring.window('okx_perp', p0, now).tradedSell[i]).toBe(0);
    // re-centred ladder: same trades land in a shifted index
    expect(ring.window('all', p0 + 10, now).tradedBuy[i - 1]).toBe(30);
    now += 4 * 60_000;
    expect(ring.window('all', p0, now).tradedBuy[i]).toBe(30);
    now += 2 * 60_000;
    expect(ring.window('all', p0, now).tradedBuy[i]).toBe(0);
    for (let s = 0; s < 2000; s++) { now += 1000; ring.add(tr('okx_perp', now, 1, 'buy', 100_000 + s)); }
    expect((ring as unknown as { slots: Map<number, unknown> }).slots.size).toBeLessThanOrEqual(306);
  });
});

// The worker module reads `self` on import; Market is exported so it can be driven directly.
vi.stubGlobal('self', Object.assign(globalThis, { postMessage: () => {} }));
const { Market } = await import('../src/worker/engine.worker');

describe('R25 reference switch: hysteresis and refetch', () => {
  let market: InstanceType<typeof Market>, urls: string[];
  const klines = (interval: string) => urls.filter(u => u.includes('fapi.binance.com') && u.includes(`interval=${interval}`)).length;
  const okx = (bar: string) => urls.filter(u => u.includes('okx.com') && u.includes('history-candles') && u.includes(`bar=${bar}`)).length;
  const ref = () => (market as unknown as { reference: VenueId | null }).reference;
  const tick = (v: VenueId | null) => { (market as unknown as { setReference(v: VenueId | null, n: number): void }).setReference(v, Date.now()); vi.advanceTimersByTime(1000); };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 7, 12));
    urls = [];
    vi.stubGlobal('fetch', (u: string) => { urls.push(String(u)); return Promise.resolve(new Response('[]', { status: 200 })); });
    market = new Market('BTC');
  });
  afterEach(() => { market.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.stubGlobal('self', globalThis); });

  it('adopts the first reference at once, then switches only after 3 consecutive ticks of the new pick', () => {
    tick('binance_perp');
    expect(ref()).toBe('binance_perp');
    tick('okx_perp'); tick('okx_perp');
    expect(ref()).toBe('binance_perp');
    tick('binance_perp'); // flap resets the count
    tick('okx_perp'); tick('okx_perp');
    expect(ref()).toBe('binance_perp');
    tick('okx_perp');
    expect(ref()).toBe('okx_perp');
  });
  it('every switch refetches 1m candles (even for a venue done before) and the 1h pace baseline', async () => {
    tick('binance_perp');
    await vi.advanceTimersByTimeAsync(10);
    expect([klines('1m'), klines('1h')]).toEqual([1, 1]);
    for (let i = 0; i < 3; i++) tick('okx_perp');
    await vi.advanceTimersByTimeAsync(10);
    expect([okx('1m'), okx('1H')]).toEqual([1, 1]);
    for (let i = 0; i < 3; i++) tick('binance_perp');
    await vi.advanceTimersByTimeAsync(10);
    expect([klines('1m'), klines('1h')]).toEqual([2, 2]);
  });
  it('a switch resets the pace window', () => {
    tick('binance_perp');
    const pace = (market as unknown as { pace: PaceMeterT }).pace;
    pace.add(tr('binance_perp', Date.now() + 1, 1e6));
    vi.advanceTimersByTime(2 * 60_000);
    expect(pace.livePerMin(Date.now())).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) tick('okx_perp');
    expect(pace.livePerMin(Date.now())).toBeNull();
  });
});
