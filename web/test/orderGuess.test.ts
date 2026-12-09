import { describe, expect, it, vi } from 'vitest';
import { GUESS_CAP, OrderGuess } from '../src/book/orderGuess';
import { VenueBook } from '../src/book/venueBook';
import type { BookMsg } from '../src/feeds/types';
import type { VenueId } from '../src/types';

function guess(px: number, ...totals: number[]): OrderGuess {
  const g = new OrderGuess();
  for (const t of totals) g.set('bid', px, t);
  return g;
}
const sum = (a: readonly number[] | undefined) => (a ?? []).reduce((s, x) => s + x, 0);

describe('OrderGuess (port of updateQueue)', () => {
  it('a new price becomes a single order', () => {
    const g = guess(100, 5);
    expect(g.orders('bid', 100)).toEqual([5]);
  });

  it('an increase appends to the back', () => {
    const g = guess(100, 5, 8);
    expect(g.orders('bid', 100)).toEqual([5, 3]);
  });

  it('a decrease takes from the largest order', () => {
    const g = guess(100, 5, 9, 6); // [5,4] then diff 3
    expect(g.orders('bid', 100)).toEqual([2, 4]);
  });

  it('a decrease past the largest order removes it and cascades', () => {
    const g = guess(100, 5, 9, 3); // [5,4], diff 6 -> 5 gone, 4 -> 3
    expect(g.orders('bid', 100)).toEqual([3]);
  });

  it('cascades into the next largest', () => {
    const g = guess(100, 5, 9, 11, 3); // [5,4,2], diff 8
    expect(g.orders('bid', 100)).toEqual([1, 2]);
  });

  it('a cascade ending exactly on a boundary leaves the rest', () => {
    const g = guess(100, 6, 11, 14, 3); // [6,5,3], diff 11
    expect(g.orders('bid', 100)).toEqual([3]);
  });

  it('an exact match removes that order without cascading', () => {
    const g = guess(100, 5, 9, 11, 7); // [5,4,2], diff 4
    expect(g.orders('bid', 100)).toEqual([5, 2]);
  });

  it('exact match is searched from the back', () => {
    const g = guess(100, 4, 6, 10, 6); // [4,2,4], diff 4 -> last 4
    expect(g.orders('bid', 100)).toEqual([4, 2]);
  });

  it('the exact match tolerance is 1 unit: 1 unit off matches, 2 units off cascades', () => {
    const u = (n: number) => n * 1e-8;
    const near = new OrderGuess();
    for (const t of [10, 14, 5]) near.set('bid', 100, u(t)); // [10,4], diff 9 is 1 unit off the 10, which leaves
    expect(near.orders('bid', 100)).toEqual([u(4)]);
    const far = new OrderGuess();
    for (const t of [10, 14, 6]) far.set('bid', 100, u(t)); // diff 8 is 2 units off the 10: eats the largest
    expect(far.orders('bid', 100)).toEqual([u(2), u(4)]);
  });

  it('sub-cent coins: an exact cancel still removes its order and an unchanged total adds nothing', () => {
    // Totals around 4e11 coins are about 4e19 units: past 2^53, so sums round. These sizes fail with exact integer compares.
    const a = 106275461732.0725, b = 364685330942.5923, c = 266357152148.31622;
    const g = new OrderGuess();
    for (const t of [a, a + b, a + b + c]) g.set('bid', 1e-8, t);
    g.set('bid', 1e-8, a + b + c); // unchanged: no phantom order
    expect(g.orders('bid', 1e-8)).toHaveLength(3);
    g.set('bid', 1e-8, a + c); // the b order cancels exactly
    const o = g.orders('bid', 1e-8)!;
    expect(o).toHaveLength(2);
    expect(o[0]).toBeCloseTo(a, -4);
    expect(o[1]).toBeCloseTo(c, -4);
  });

  it('an equal total changes nothing', () => {
    const g = guess(100, 5, 8, 8);
    expect(g.orders('bid', 100)).toEqual([5, 3]);
  });

  it('set to 0 deletes the price', () => {
    const g = guess(100, 5);
    g.set('bid', 100, 0);
    expect(g.orders('bid', 100)).toBeUndefined();
    expect(g.size('bid')).toBe(0);
  });

  it('drop forgets one price', () => {
    const g = guess(100, 5);
    g.set('bid', 101, 2);
    g.drop('bid', 100);
    expect(g.orders('bid', 100)).toBeUndefined();
    expect(g.size('bid')).toBe(1);
  });

  it('load makes one order per level; reset empties both sides', () => {
    const g = new OrderGuess();
    g.load('bid', [[100, 1.5], [99, 2]]);
    g.load('ask', [[101, 3]]);
    expect(g.orders('bid', 100)).toEqual([1.5]);
    expect(g.orders('bid', 99)).toEqual([2]);
    expect(g.size('bid')).toBe(2);
    expect(g.size('ask')).toBe(1);
    g.reset();
    expect(g.size('bid')).toBe(0);
    expect(g.size('ask')).toBe(0);
  });

  it('tolerates a difference of 1 unit when matching exactly', () => {
    const g = new OrderGuess();
    g.set('bid', 100, 0.5);
    g.set('bid', 100, 0.80000001); // appends 0.30000001
    g.set('bid', 100, 0.50000001); // drops 0.3
    expect(g.orders('bid', 100)).toEqual([0.5]);
  });

  it('keeps at most GUESS_CAP orders and the same total', () => {
    const g = new OrderGuess();
    let total = 0;
    for (let i = 1; i <= 70; i++) {
      total += i * 0.01;
      g.set('ask', 100, total);
    }
    const o = g.orders('ask', 100)!;
    expect(GUESS_CAP).toBe(64);
    expect(o.length).toBe(64);
    expect(sum(o)).toBeCloseTo(total, 6);
  });

  it('merges the two smallest at the earlier position', () => {
    const g = new OrderGuess();
    // fill to the cap with sizes 10..73 (distinct), then add a small one
    let total = 0;
    for (let i = 0; i < GUESS_CAP; i++) {
      total += 10 + i;
      g.set('bid', 1, total);
    }
    g.set('bid', 1, total + 1); // order of 1 appended -> 65 -> merge 1 and 10
    const o = g.orders('bid', 1)!;
    expect(o.length).toBe(GUESS_CAP);
    expect(o[0]).toBe(11);
    expect(o[1]).toBe(11);
  });

  it('returns coin units', () => {
    const g = new OrderGuess();
    g.set('bid', 100, 1.5);
    expect(g.orders('bid', 100)).toEqual([1.5]);
  });
});

describe('VenueBook guess', () => {
  const msg = (venue: VenueId, o: Partial<BookMsg>): BookMsg => ({ kind: 'delta', venue, coin: 'BTC', t: 1,
    bids: [[99, 1]], asks: [[101, 1]], ...o });
  const bybit = (o: Partial<BookMsg>) => msg('bybit_perp', o);
  const synced = (venue: VenueId = 'bybit_perp') => {
    const book = new VenueBook(venue);
    expect(book.apply(msg(venue, { kind: 'snapshot', seq: 1 }))).toBe('ok');
    return book;
  };

  it('a snapshot then deltas give the expected queues', () => {
    const book = synced();
    expect(book.orders('bid', 99)).toEqual([1]);
    book.apply(bybit({ seq: 2, bids: [[99, 3]], asks: [] }));
    expect(book.orders('bid', 99)).toEqual([1, 2]);
    book.apply(bybit({ seq: 3, bids: [[99, 2.5]], asks: [[101, 0]] }));
    expect(book.orders('bid', 99)).toEqual([1, 1.5]);
    expect(book.orders('ask', 101)).toEqual([]);
    expect(book.orders('bid', 98)).toEqual([]);
  });

  it('a second snapshot with the same sizes keeps the guessed orders', () => {
    const book = synced();
    book.apply(bybit({ seq: 2, bids: [[99, 3]], asks: [] }));
    book.apply(bybit({ kind: 'snapshot', seq: 5, bids: [[99, 3]] }));
    expect(book.orders('bid', 99)).toEqual([1, 2]);
  });

  it('a sequence gap leaves no orders', () => {
    const spot = synced('bybit_spot');
    expect(spot.apply(msg('bybit_spot', { seq: 5, bids: [[99, 3]] }))).toBe('gap');
    expect(spot.orders('bid', 99)).toEqual([]);
  });

  it('an ignored delta does not reach the guess', () => {
    const book = synced();
    expect(book.apply(bybit({ seq: 1, bids: [[99, 9]] }))).toBe('ignored');
    expect(book.orders('bid', 99)).toEqual([1]);
  });

  it('a crossed book clears the guess', () => {
    const book = synced();
    expect(book.apply(bybit({ seq: 2, bids: [[102, 1]], asks: [] }))).toBe('gap');
    expect(book.orders('bid', 99)).toEqual([]);
  });

  it('Kraken keeps at most 1,000 bid prices in the guess', () => {
    const book = new VenueBook('kraken_spot');
    const bids = Array.from({ length: 1005 }, (_, i) => [1000 - i, 1] as [number, number]);
    expect(book.apply(msg('kraken_spot', { kind: 'snapshot', bids, asks: [[2000, 1]] }))).toBe('ok');
    expect((book as any).guess.size('bid')).toBe(1000);
    book.apply(msg('kraken_spot', { bids: [[1100, 1], [1101, 1]], asks: [] }));
    expect((book as any).guess.size('bid')).toBe(1000);
    expect(book.orders('bid', 1101)).toEqual([1]);
    expect(book.orders('bid', 1)).toEqual([]);
  });

  it('Hyperliquid: snapshots without counts keep the guess across them', () => {
    const book = new VenueBook('hyperliquid_perp');
    book.apply(msg('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 1], [98, 2]] }));
    book.apply(msg('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 4], [98, 2]] }));
    expect(book.orders('bid', 99)).toEqual([1, 3]);
    expect(book.orders('bid', 98)).toEqual([2]);
  });

  it('a book built with guess off returns one order', () => {
    const book = new VenueBook('bybit_perp', { guess: false });
    book.apply(msg('bybit_perp', { kind: 'snapshot', seq: 1 }));
    book.apply(bybit({ seq: 2, bids: [[99, 3]], asks: [] }));
    expect(book.orders('bid', 99)).toEqual([3]);
    expect(book.orders('bid', 98)).toEqual([]);
  });

  it('an OKX extension price is one order', () => {
    const book = synced('okx_perp');
    book.extend(msg('okx_perp', { kind: 'snapshot', bids: [[90, 7]], asks: [[110, 8]] }));
    expect(book.levels('bid').map(l => l[0])).toEqual([99, 90]);
    expect(book.orders('bid', 90)).toEqual([7]);
    expect(book.orders('ask', 110)).toEqual([8]);
    expect(book.orders('bid', 91)).toEqual([]);
  });

  it('restore gives one order per level', () => {
    const book = synced();
    book.apply(bybit({ seq: 2, bids: [[99, 3]], asks: [] }));
    const copy = new VenueBook('bybit_perp');
    copy.restore(book.snapshot());
    expect(copy.orders('bid', 99)).toEqual([3]);
    expect(copy.orders('ask', 101)).toEqual([1]);
  });
});

const stampsOf = (g: OrderGuess, px = 100, side: 'bid' | 'ask' = 'bid') => g.stamps(side, px);

describe('OrderGuess age', () => {
  it('a pushed order gets since = now and is not early', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 5]]), 1000);
    g.set('bid', 100, 8, 2000);
    expect(stampsOf(g)).toEqual([-1000, 2000]);
  });

  it('a partial decrease keeps the order since; an exact match removes it', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 5]]), 1000);
    g.set('bid', 100, 9, 2000); // [5, 4]
    g.set('bid', 100, 8, 3000); // eats the largest: 5 -> 4
    expect(g.orders('bid', 100)).toEqual([4, 4]);
    expect(stampsOf(g)).toEqual([-1000, 2000]);
    g.set('bid', 100, 4, 4000); // exact match from the back removes the 2000 order
    expect(stampsOf(g)).toEqual([-1000]);
  });

  it('a merge keeps the earlier since and its early flag', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 1]]), 500);
    let total = 1;
    for (let i = 0; i < GUESS_CAP; i++) {
      total += 10 + i;
      g.set('bid', 100, total, 1000 + i);
    }
    const s = stampsOf(g)!;
    expect(s).toHaveLength(GUESS_CAP);
    expect(s[0]).toBe(-500); // the 1 and the 10 merged: the early 500 wins
    expect(s[1]).toBe(1001);
  });

  it('the first load is all early; a reset starts over', () => {
    const g = new OrderGuess();
    g.load('bid', [[100, 2], [99, 3]], 700);
    expect(stampsOf(g, 100)).toEqual([-700]);
    expect(stampsOf(g, 99)).toEqual([-700]);
    g.reset();
    g.load('bid', [[100, 2]], 900);
    expect(stampsOf(g, 100)).toEqual([-900]);
  });

  it('reconcile keeps queues and ages, drops prices that left, applies the rule on changes', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 2], [99, 3], [98, 1]]), 1000);
    g.set('bid', 99, 5, 1500); // [3, 2]
    g.sync('bid', new Map([[100, 2], [99, 5], [98, 1.5]]), 2000);
    expect(g.orders('bid', 100)).toEqual([2]);
    expect(g.orders('bid', 99)).toEqual([3, 2]);
    expect(stampsOf(g, 99)).toEqual([-1000, 1500]);
    expect(g.orders('bid', 98)).toEqual([1, 0.5]);
    expect(stampsOf(g, 98)).toEqual([-1000, 2000]);
    g.sync('bid', new Map([[100, 2]]), 3000);
    expect(g.orders('bid', 99)).toBeUndefined();
    expect(g.size('bid')).toBe(1);
  });

  it('a new price beyond the given edge is early, one inside it is a new order', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 1], [98, 1]]), 1000);
    g.sync('bid', new Map([[100, 1], [99, 1], [98, 1], [97, 1], [96, 1]]), 2000, undefined, 98);
    expect(stampsOf(g, 99)).toEqual([2000]);
    expect(stampsOf(g, 97)).toEqual([-2000]);
    expect(stampsOf(g, 96)).toEqual([-2000]);
    const a = new OrderGuess();
    a.sync('ask', new Map([[101, 1], [103, 1]]), 1000);
    a.sync('ask', new Map([[101, 1], [102, 1], [104, 1]]), 2000, undefined, 103);
    expect(a.stamps('ask', 102)).toEqual([2000]);
    expect(a.stamps('ask', 104)).toEqual([-2000]);
  });

  it('a delta price beyond the edge is early, inside it new', () => {
    const g = new OrderGuess();
    g.sync('ask', new Map([[101, 1], [103, 1]]), 1000);
    g.set('ask', 102, 1, 1500, undefined, 103);
    g.set('ask', 105, 1, 1600, undefined, 103);
    expect(g.stamps('ask', 102)).toEqual([1500]);
    expect(g.stamps('ask', 105)).toEqual([-1600]);
  });
});

describe('OrderGuess counts', () => {
  const u = (n: number) => n;
  it('no queue yet: splits into n equal orders', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 9]]), 1000, new Map([[100, 3]]));
    expect(g.orders('bid', 100)).toEqual([3, 3, 3].map(u));
    expect(stampsOf(g)).toEqual([-1000, -1000, -1000]);
  });

  it('size up with n = m+1 is one new order; size down with n = m-1 removes one', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 6]]), 1000, new Map([[100, 2]])); // [3,3]
    g.sync('bid', new Map([[100, 10]]), 2000, new Map([[100, 3]]));
    expect(g.orders('bid', 100)).toEqual([3, 3, 4]);
    expect(stampsOf(g)).toEqual([-1000, -1000, 2000]);
    g.sync('bid', new Map([[100, 7]]), 3000, new Map([[100, 2]])); // a 3 leaves, searched from the back
    expect(g.orders('bid', 100)).toEqual([3, 4]);
    expect(stampsOf(g)).toEqual([-1000, 2000]);
  });

  it('count below the guess merges the two smallest, the earlier since wins', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 3]]), 1000);
    g.set('bid', 100, 4, 2000);
    g.set('bid', 100, 9, 3000); // [3, 1, 5]
    g.sync('bid', new Map([[100, 9]]), 4000, new Map([[100, 2]]));
    expect(g.orders('bid', 100)).toEqual([4, 5]); // 3 + 1 merged at the earlier position
    expect(stampsOf(g)).toEqual([-1000, 3000]);
  });

  it('count above the guess splits the largest into equal halves that keep its since', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 4]]), 1000);
    g.set('bid', 100, 6, 2000); // [4, 2]
    g.sync('bid', new Map([[100, 6]]), 3000, new Map([[100, 3]]));
    expect(g.orders('bid', 100)).toEqual([2, 2, 2]);
    expect(stampsOf(g)).toEqual([-1000, -1000, 2000]);
  });

  it('a missing, zero or non-finite n applies the normal rule only', () => {
    for (const n of [undefined, 0, Number.NaN, Infinity]) {
      const g = new OrderGuess();
      g.sync('bid', new Map([[100, 4]]), 1000, n === undefined ? undefined : new Map([[100, n]]));
      expect(g.orders('bid', 100)).toEqual([4]);
      g.sync('bid', new Map([[100, 6]]), 2000, n === undefined ? undefined : new Map([[100, n]]));
      expect(g.orders('bid', 100)).toEqual([4, 2]);
    }
  });

  it('n above GUESS_CAP is capped', () => {
    const g = new OrderGuess();
    g.sync('bid', new Map([[100, 200]]), 1000, new Map([[100, 500]]));
    expect(g.orders('bid', 100)).toHaveLength(GUESS_CAP);
    g.sync('bid', new Map([[100, 201]]), 2000, new Map([[100, 500]]));
    expect(g.orders('bid', 100)).toHaveLength(GUESS_CAP);
  });
});

describe('VenueBook guess across snapshots', () => {
  const NOW = 1_700_000_000_000;
  const base = (venue: VenueId, o: Partial<BookMsg>): BookMsg => ({ kind: 'delta', venue, coin: 'BTC', t: 1,
    bids: [[99, 1]], asks: [[101, 1]], ...o });

  it('a Binance re-snapshot with the same sizes keeps every guessed order and its age; a changed size applies the rule', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const book = new VenueBook('binance_perp');
      book.apply(base('binance_perp', { kind: 'snapshot', seq: 10, bids: [[99, 1], [98, 2]], asks: [[101, 1]] }));
      vi.setSystemTime(NOW + 5000);
      expect(book.apply(base('binance_perp', { seq: 11, firstSeq: 10, prevSeq: 10, bids: [[99, 3]], asks: [] }))).toBe('ok');
      vi.setSystemTime(NOW + 9000);
      book.apply(base('binance_perp', { kind: 'snapshot', seq: 12, bids: [[99, 3], [98, 2]], asks: [[101, 1]] }));
      book.apply(base('binance_perp', { seq: 13, firstSeq: 12, prevSeq: 12, bids: [], asks: [] })); // links the book
      expect(book.orders('bid', 99)).toEqual([1, 2]);
      expect(book.orderStamps('bid', 99)).toEqual([-NOW, NOW + 5000]);
      book.apply(base('binance_perp', { kind: 'snapshot', seq: 14, bids: [[99, 1], [98, 2]], asks: [[101, 1]] }));
      book.apply(base('binance_perp', { seq: 15, firstSeq: 14, prevSeq: 14, bids: [], asks: [] }));
      expect(book.orders('bid', 99)).toEqual([1]); // the 2 left exactly
      expect(book.orderStamps('bid', 99)).toEqual([-NOW]);
    } finally { vi.useRealTimers(); }
  });

  it('a clear resets the guess so the next snapshot is all early again', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const book = new VenueBook('bybit_perp');
      book.apply(base('bybit_perp', { kind: 'snapshot', seq: 1 }));
      book.apply(base('bybit_perp', { seq: 2, bids: [[99, 3]], asks: [] }));
      book.clear();
      vi.setSystemTime(NOW + 60_000);
      book.apply(base('bybit_perp', { kind: 'snapshot', seq: 9, bids: [[99, 3]] }));
      expect(book.orders('bid', 99)).toEqual([3]);
      expect(book.orderStamps('bid', 99)).toEqual([-(NOW + 60_000)]);
    } finally { vi.useRealTimers(); }
  });

  it('Hyperliquid snapshots with n give n orders and keep them across snapshots', () => {
    const book = new VenueBook('hyperliquid_perp');
    const counts = (b: [number, number][], a: [number, number][]) => ({ bids: new Map(b), asks: new Map(a) });
    book.apply(base('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 6]], asks: [[101, 2]],
      counts: counts([[99, 3]], [[101, 1]]) }));
    expect(book.orders('bid', 99)).toEqual([2, 2, 2]);
    expect(book.orders('ask', 101)).toEqual([2]);
    book.apply(base('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 9]], asks: [[101, 2]],
      counts: counts([[99, 4]], [[101, 1]]) }));
    expect(book.orders('bid', 99)).toEqual([2, 2, 2, 3]);
  });

  it('prices only the OKX extension supplies, or a guess-off book, have no age', () => {
    const book = new VenueBook('okx_perp');
    book.apply(base('okx_perp', { kind: 'snapshot', seq: 1, prevSeq: 0 }));
    book.extend(base('okx_perp', { kind: 'snapshot', bids: [[90, 7]], asks: [] }));
    expect(book.orders('bid', 90)).toEqual([7]);
    expect(book.orderStamps('bid', 90)).toBeUndefined();
    const off = new VenueBook('bybit_perp', { guess: false });
    off.apply(base('bybit_perp', { kind: 'snapshot', seq: 1 }));
    expect(off.orderStamps('bid', 99)).toBeUndefined();
  });
});

describe('visible range comes from the book before each update', () => {
  const NOW = 1_700_000_000_000;
  const hl = (bids: [number, number][], asks: [number, number][] = [[200, 1]]): BookMsg =>
    ({ kind: 'snapshot', venue: 'hyperliquid_perp', coin: 'BTC', t: 1, bids, asks });
  const range = (hi: number, lo: number): [number, number][] => {
    const out: [number, number][] = [];
    for (let p = hi; p >= lo; p--) out.push([p, 1]);
    return out;
  };

  it('Hyperliquid window: levels that scroll out and come back are early, the rest keep their ages', () => {
    vi.useFakeTimers();
    try {
      const book = new VenueBook('hyperliquid_perp');
      vi.setSystemTime(NOW);
      book.apply(hl(range(100, 81)));
      vi.setSystemTime(NOW + 1000);
      book.apply(hl(range(110, 91))); // 90..81 scroll out; 110..101 are inside the old range side (above best bid), so new
      vi.setSystemTime(NOW + 2000);
      book.apply(hl(range(100, 81)));
      for (let p = 90; p >= 81; p--) expect(book.orderStamps('bid', p)).toEqual([-(NOW + 2000)]);
      for (let p = 100; p >= 91; p--) expect(book.orderStamps('bid', p)).toEqual([-NOW]);
    } finally { vi.useRealTimers(); }
  });

  it('a new price inside the previously visible range is a new order now', () => {
    vi.useFakeTimers();
    try {
      const book = new VenueBook('hyperliquid_perp');
      vi.setSystemTime(NOW);
      book.apply(hl([[100, 1], [98, 1], [96, 1]]));
      vi.setSystemTime(NOW + 1000);
      book.apply(hl([[100, 1], [99, 1], [98, 1], [96, 1], [95, 1]]));
      expect(book.orderStamps('bid', 99)).toEqual([NOW + 1000]);
      expect(book.orderStamps('bid', 95)).toEqual([-(NOW + 1000)]);
    } finally { vi.useRealTimers(); }
  });

  it('a trimmed outer level that reappears is early', () => {
    vi.useFakeTimers();
    try {
      const book = new VenueBook('kraken_spot');
      vi.setSystemTime(NOW);
      const bids = Array.from({ length: 1000 }, (_, i) => [2000 - i, 1] as [number, number]);
      book.apply({ kind: 'snapshot', venue: 'kraken_spot', coin: 'BTC', t: 1, bids, asks: [[3000, 1]] });
      vi.setSystemTime(NOW + 1000);
      book.apply({ kind: 'delta', venue: 'kraken_spot', coin: 'BTC', t: 1, bids: [[2001, 1]], asks: [] }); // pushes 1001 out
      expect(book.orders('bid', 1001)).toEqual([]);
      vi.setSystemTime(NOW + 2000);
      book.apply({ kind: 'delta', venue: 'kraken_spot', coin: 'BTC', t: 1, bids: [[2001, 0], [1001, 1]], asks: [] });
      expect(book.orderStamps('bid', 1001)).toEqual([-(NOW + 2000)]);
    } finally { vi.useRealTimers(); }
  });

  it('a Binance delta price beyond the snapshot coverage is early, inside it new', () => {
    vi.useFakeTimers();
    try {
      const book = new VenueBook('binance_perp');
      const m = (o: Partial<BookMsg>): BookMsg => ({ kind: 'delta', venue: 'binance_perp', coin: 'BTC', t: 1, bids: [], asks: [], ...o });
      vi.setSystemTime(NOW);
      book.apply(m({ kind: 'snapshot', seq: 10, bids: [[100, 1], [98, 1]], asks: [[101, 1]] }));
      vi.setSystemTime(NOW + 1000);
      expect(book.apply(m({ seq: 11, firstSeq: 10, prevSeq: 10, bids: [[99, 1], [97, 1]] }))).toBe('ok');
      expect(book.orderStamps('bid', 99)).toEqual([NOW + 1000]);
      expect(book.orderStamps('bid', 97)).toEqual([-(NOW + 1000)]);
    } finally { vi.useRealTimers(); }
  });
});
