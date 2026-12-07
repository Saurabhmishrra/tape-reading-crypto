import { describe, expect, it } from 'vitest';
import { GUESS_CAP, OrderGuess } from '../src/book/orderGuess';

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
