import { expect, it } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import { CandleBuilder, mergeUpdate } from '../src/engine/candles';
import { createStore, CAPS } from '../src/app/state';
import { missingWindows } from '../src/data/sharedDepth';
import { autoWindow, visibleWindow } from '../src/ui/map/heat';
import type { BookMsg, Order } from '../src/feeds/types';
import type { Candle, GridColumn, Trade } from '../src/types';

function random() {
  let seed = 42;
  return (n: number) => Math.floor(((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32) * n);
}

it('patches both book sides like a fresh sort, including repeated keys and deletions, without changing prior views', () => {
  const rnd = random(), book = new VenueBook('coinbase_spot'), bids = new Map<number, number>(), asks = new Map<number, number>();
  const levels = (bid: boolean, n: number): Order[] => Array.from({ length: n }, () => [
    5000 + (bid ? -1 : 1) * (1 + rnd(250)), rnd(5),
  ]);
  for (let i = 0; i < 300; i++) {
    const msg: BookMsg = { kind: i === 0 ? 'snapshot' : 'delta', venue: book.venue, coin: 'BTC', t: i + 1,
      bids: levels(true, i ? rnd(13) : 600), asks: levels(false, i ? rnd(13) : 600) };
    const old = book.nativeLevels('bid'), before = JSON.stringify(old);
    expect(book.apply(msg)).toBe('ok');
    expect(JSON.stringify(old)).toBe(before);
    for (const [name, held, delta] of [['bid', bids, msg.bids], ['ask', asks, msg.asks]] as const) {
      for (const [p, q] of delta) if (q) held.set(p, q); else held.delete(p);
      const sorted = [...held].sort((a, b) => name === 'bid' ? b[0] - a[0] : a[0] - b[0]);
      expect(JSON.stringify(book.nativeLevels(name))).toBe(JSON.stringify(sorted));
    }
  }
  expect(book.apply({ kind: 'delta', venue: book.venue, coin: 'BTC', t: 400, bids: [[6000, 1]], asks: [] })).toBe('gap');
  expect(book.ready).toBe(false);
});

it('keeps both candle series exact through late trades, reseeds, rollover and expiry with bounded messages', () => {
  for (const [step, limit] of [[5000, 180], [60_000, 1440]] as const) {
    const b = new CandleBuilder(step, limit + 10);
    const seed = Array.from({ length: limit }, (_, i) => ({ t: i * step, o: 1, h: 1, l: 1, c: 1, v: 5 }));
    b.seed(seed, limit * step);
    let held: Candle[] = [];
    for (let i = 0; i < 80; i++) {
      const now = limit * step + i * 1000;
      b.onTick(now, 30 + i, 50);
      if (i % 7 === 2) b.onTick(now - 7000, 3, 1);
      if (i === 22) b.seed([{ ...seed[limit - 5]!, h: 99 }], now);
      const cut = now - limit * step;
      const full = i === 0 || i === 35;
      const update = structuredClone(b.takeUpdate(limit, cut, full));
      if (!full && i !== 22) expect(update.bars.length).toBeLessThanOrEqual(4);
      held = mergeUpdate(held, full ? undefined : update.first, update.bars);
      expect(JSON.stringify(held)).toBe(JSON.stringify(b.raw().slice(-limit).filter(c => c.t >= cut)));
    }
    const expired = b.takeUpdate(limit, Infinity, false);
    expect(mergeUpdate(held, expired.first, expired.bars)).toEqual([]);
    expect(b.takeUpdate(limit, 0, false).bars).toHaveLength(limit);
  }
});

it('selects the original exact ranks with ties, sparse rows and stride across uneven arrays', () => {
  const rnd = random();
  const cols = Array.from({ length: 501 }, (_, i) => ({
    p0: 0, bin: 1, bids: Float32Array.from({ length: 805 + i % 3 }, () => rnd(100)),
    asks: Float32Array.from({ length: 805 + i % 3 }, () => rnd(7)),
  }));
  const ref = (a: number[]) => {
    a.sort((x, y) => x - y);
    const lo = a[Math.floor(a.length * .35)]!;
    return { lo, hi: Math.max(lo * 1.5, a[Math.floor(a.length * .995)]!) };
  };
  let n = 0;
  const visible: number[] = [], all: number[] = [];
  for (const c of cols) for (let j = 0; j < c.bids.length; j++) {
    const b = c.bids[j]!, a = c.asks[j]!;
    if (n++ % 2 === 0) { if (b) visible.push(b); if (a) visible.push(a); }
  }
  n = 0;
  const values = cols.flatMap(c => [c.bids, c.asks]);
  for (const v of values) for (const x of v) if (n++ % 2 === 0 && x) all.push(x);
  expect(visibleWindow(cols, 0, 500, 0, Infinity)).toEqual(ref(visible));
  expect(autoWindow(values)).toEqual(ref(all));
  expect(autoWindow([new Float32Array(10000).fill(2)])).toEqual({ lo: 2, hi: 3 });
});

it('never redownloads a complete local depth window or skips a missing interior second', () => {
  const now = 1_800_000_000_551;
  const cached = Array.from({ length: 1800 }, (_, i) => ({ t: now - 551 - i * 1000 } as GridColumn));
  expect(missingWindows(now, null, cached)).toEqual([]);
  const t = cached[712]!.t;
  expect(missingWindows(now, null, cached.filter(c => c.t !== t))).toEqual([{ after: t - 1000, until: t }]);
  expect(missingWindows(now, null, cached.slice(10))).toHaveLength(1);
});

it('preserves the stable tape order and both retention budgets for overlapping and delayed batches', () => {
  const store = createStore(), rnd = random();
  let prior: Trade[] = [];
  for (let k = 0; k < 60; k++) {
    const batch: Trade[] = Array.from({ length: 100 }, (_, j) => ({ id: k + '/' + j, coin: 'BTC', venue: 'okx_perp',
      t: k * 5000 - rnd(15) * 300, px: 1000, side: 'buy', usd: [1, 25_000, 1e6][rnd(3)]! }));
    const sorted = [...batch, ...prior].sort((a, b) => b.t - a.t);
    const keep = new Set([...sorted.slice(0, CAPS.tapePrints), ...sorted.filter(p => p.usd >= 25_000).slice(0, CAPS.bigPrints)]);
    const extra = sorted.filter(p => !keep.has(p) && p.usd >= 200_000 && sorted[0]!.t - p.t <= CAPS.cascadeMs);
    for (const p of extra.slice(0, CAPS.cascadePrints)) keep.add(p);
    prior = sorted.filter(p => keep.has(p));
    store.pushTape(batch);
    expect(store.get().tapePrints.map(p => p.id)).toEqual(prior.map(p => p.id));
  }
});
