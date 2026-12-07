import { describe, expect, it } from 'vitest';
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

  it('a second snapshot resets to one order per price', () => {
    const book = synced();
    book.apply(bybit({ seq: 2, bids: [[99, 3]], asks: [] }));
    book.apply(bybit({ kind: 'snapshot', seq: 5, bids: [[99, 3]] }));
    expect(book.orders('bid', 99)).toEqual([3]);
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

  it('Hyperliquid: two snapshots in a row give one order per price', () => {
    const book = new VenueBook('hyperliquid_perp');
    book.apply(msg('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 1], [98, 2]] }));
    book.apply(msg('hyperliquid_perp', { bids: [[99, 4]], asks: [] }));
    book.apply(msg('hyperliquid_perp', { kind: 'snapshot', bids: [[99, 4], [98, 2]] }));
    expect(book.orders('bid', 99)).toEqual([4]);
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
