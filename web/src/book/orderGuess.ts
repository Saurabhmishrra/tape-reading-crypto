import type { Order } from '../feeds/types';
import type { BookSide } from './venueBook';

/** Most guessed orders kept per price. */
export const GUESS_CAP = 64;

const SCALE = 1e8;
const toUnits = (size: number): number => Math.round(size * SCALE);
/** Relative rounding slack of a queue total; below 2^50 units it is under one unit and sums are exact. */
const slack = (total: number): number => Math.abs(total) * 2 ** -50;

/**
 * Splits each price's total size into guessed individual orders, using the rule
 * from the L3 app's updateQueue: a rise is a new order at the back; a fall
 * removes an order that matches the drop (searched from the back, within 1 unit),
 * otherwise eats the largest order, cascading into the next largest.
 * Sizes are held as integers (1e-8 coin units) so sums stay exact; past 2^53 units (sub-cent coins) comparisons
 * use a relative tolerance instead.
 */
export class OrderGuess {
  private books: Record<BookSide, Map<number, number[]>> = { bid: new Map(), ask: new Map() };

  reset(): void {
    this.books.bid.clear();
    this.books.ask.clear();
  }

  load(side: BookSide, levels: Iterable<Order>): void {
    const book = this.books[side];
    book.clear();
    for (const [px, size] of levels) {
      const u = toUnits(size);
      if (u > 0) book.set(px, [u]);
    }
  }

  set(side: BookSide, px: number, size: number): void {
    const book = this.books[side];
    const total = toUnits(size);
    if (total <= 0) {
      book.delete(px);
      return;
    }
    const q = book.get(px);
    if (!q) {
      book.set(px, [total]);
      return;
    }
    let old = 0;
    for (const o of q) old += o;
    // Exact for BTC/ETH sums (slack under 1 unit is ignored); relative once sums outgrow 2^53.
    const eps = slack(old) < 1 ? 0 : slack(old);
    if (total - old > eps) {
      q.push(total - old);
      if (q.length > GUESS_CAP) mergeSmallest(q);
    } else if (old - total > eps) {
      decrease(q, old - total, Math.max(1, eps));
    }
  }

  drop(side: BookSide, px: number): void {
    this.books[side].delete(px);
  }

  orders(side: BookSide, px: number): readonly number[] | undefined {
    const q = this.books[side].get(px);
    return q && q.map((u) => u / SCALE);
  }

  size(side: BookSide): number {
    return this.books[side].size;
  }
}

function decrease(q: number[], diff: number, eps: number): void {
  for (let i = q.length - 1; i >= 0; i--) {
    if (Math.abs((q[i] ?? 0) - diff) <= eps) {
      q.splice(i, 1);
      return;
    }
  }
  let remaining = diff;
  while (remaining > 0 && q.length > 0) {
    let big = 0;
    for (let i = 1; i < q.length; i++) if ((q[i] ?? 0) > (q[big] ?? 0)) big = i;
    const size = q[big] ?? 0;
    if (size > remaining) {
      q[big] = size - remaining;
      return;
    }
    remaining -= size;
    q.splice(big, 1);
  }
}

/** Merge the two smallest orders into one, at the earlier one's position. */
function mergeSmallest(q: number[]): void {
  const at = (i: number): number => q[i] ?? 0;
  let a = 0;
  for (let i = 1; i < q.length; i++) if (at(i) < at(a)) a = i;
  let b = a === 0 ? 1 : 0;
  for (let i = 0; i < q.length; i++) if (i !== a && at(i) < at(b)) b = i;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  q[lo] = at(lo) + at(hi);
  q.splice(hi, 1);
}
