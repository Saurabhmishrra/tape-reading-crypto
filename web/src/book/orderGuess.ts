import type { Order } from '../feeds/types';
import type { BookSide } from './venueBook';

/** Most guessed orders kept per price. */
export const GUESS_CAP = 64;

const SCALE = 1e8;
const toUnits = (size: number): number => Math.round(size * SCALE);
/** Relative rounding slack of a queue total; below 2^50 units it is under one unit and sums are exact. */
const slack = (total: number): number => Math.abs(total) * 2 ** -50;

/** One price's guessed orders: sizes in units and, in parallel, each order's age stamp (see `OrderGuess`). */
interface Queue { u: number[]; s: number[] }

/**
 * Splits each price's total size into guessed individual orders, using the rule
 * from the L3 app's updateQueue: a rise is a new order at the back; a fall
 * removes an order that matches the drop (searched from the back, within 1 unit),
 * otherwise eats the largest order, cascading into the next largest.
 * Sizes are held as integers (1e-8 coin units) so sums stay exact; past 2^53 units (sub-cent coins) comparisons
 * use a relative tolerance instead.
 *
 * Each order also carries when it was first seen. That stamp is `since` (ms, positive) when the order was seen
 * being placed, and `-since` when its true start is unknown ("early": it was there when the guess started, or its
 * price came into view from beyond the previously visible edge). Times passed in must be positive.
 */
export class OrderGuess {
  private books: Record<BookSide, Map<number, Queue>> = { bid: new Map(), ask: new Map() };
  /** Outermost price visible on each side after the last reconcile, widened by any price added beyond it. */
  private edges: Record<BookSide, number | null> = { bid: null, ask: null };

  reset(): void {
    this.books.bid.clear();
    this.books.ask.clear();
    this.edges.bid = this.edges.ask = null;
  }

  /** First load, or a reload: reconcile the guess to these levels (the first load after a reset is all early). */
  load(side: BookSide, levels: Iterable<Order>, now: number = Date.now(), counts?: ReadonlyMap<number, number>): void {
    this.sync(side, new Map(levels), now, counts);
  }

  /**
   * A snapshot: keep the guess across it. Prices the new book no longer holds are dropped; each level then gets
   * the normal `set` rule. A new price strictly beyond the previous outermost visible price is early; a new price
   * inside it is a new order now. With no previous prices (just after a reset) everything is early.
   */
  sync(side: BookSide, levels: ReadonlyMap<number, number>, now: number, counts?: ReadonlyMap<number, number>): void {
    const book = this.books[side];
    for (const px of book.keys()) if (!levels.has(px)) book.delete(px);
    const prev = this.edges[side];
    const bid = side === 'bid';
    let edge: number | null = null;
    for (const [px, size] of levels) {
      if (!(size > 0)) continue;
      edge = edge === null ? px : bid ? Math.min(edge, px) : Math.max(edge, px);
      const early = prev === null || (bid ? px < prev : px > prev);
      this.put(book, px, toUnits(size), now, early, counts?.get(px));
    }
    this.edges[side] = edge;
  }

  set(side: BookSide, px: number, size: number, now: number = Date.now(), n?: number): void {
    const book = this.books[side];
    const total = toUnits(size);
    if (total <= 0) {
      book.delete(px);
      return;
    }
    const prev = this.edges[side];
    const bid = side === 'bid';
    const beyond = prev === null || (bid ? px < prev : px > prev);
    this.put(book, px, total, now, beyond && !book.has(px), n);
    if (beyond) this.edges[side] = px;
  }

  private put(book: Map<number, Queue>, px: number, total: number, now: number, early: boolean, n?: number): void {
    if (total <= 0) {
      book.delete(px);
      return;
    }
    const want = n !== undefined && Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), GUESS_CAP) : 0;
    let q = book.get(px);
    if (!q) {
      const stamp = early ? -now : now;
      const k = Math.min(want || 1, total);
      const base = Math.floor(total / k);
      q = { u: [], s: [] };
      for (let i = 0; i < k; i++) {
        q.u.push(i === k - 1 ? total - base * (k - 1) : base);
        q.s.push(stamp);
      }
      book.set(px, q);
      return;
    }
    let old = 0;
    for (const o of q.u) old += o;
    // Exact for BTC/ETH sums (slack under 1 unit is ignored); relative once sums outgrow 2^53.
    const eps = slack(old) < 1 ? 0 : slack(old);
    if (total - old > eps) {
      q.u.push(total - old);
      q.s.push(now);
      if (q.u.length > GUESS_CAP) mergeSmallest(q);
    } else if (old - total > eps) {
      decrease(q, old - total, Math.max(1, eps));
    }
    if (want) {
      while (q.u.length > want) mergeSmallest(q);
      while (q.u.length < want && splitLargest(q)) { /* until the count matches or nothing can split */ }
    }
  }

  drop(side: BookSide, px: number): void {
    this.books[side].delete(px);
  }

  orders(side: BookSide, px: number): readonly number[] | undefined {
    const q = this.books[side].get(px);
    return q && q.u.map((u) => u / SCALE);
  }

  /** Age stamps in the order of `orders()`: `since` ms, or `-since` for an early order. */
  stamps(side: BookSide, px: number): readonly number[] | undefined {
    return this.books[side].get(px)?.s;
  }

  size(side: BookSide): number {
    return this.books[side].size;
  }
}

function removeAt(q: Queue, i: number): void {
  q.u.splice(i, 1);
  q.s.splice(i, 1);
}

function decrease(q: Queue, diff: number, eps: number): void {
  const u = q.u;
  for (let i = u.length - 1; i >= 0; i--) {
    if (Math.abs((u[i] ?? 0) - diff) <= eps) {
      removeAt(q, i);
      return;
    }
  }
  let remaining = diff;
  while (remaining > 0 && u.length > 0) {
    let big = 0;
    for (let i = 1; i < u.length; i++) if ((u[i] ?? 0) > (u[big] ?? 0)) big = i;
    const size = u[big] ?? 0;
    if (size > remaining) {
      u[big] = size - remaining;
      return;
    }
    remaining -= size;
    removeAt(q, big);
  }
}

/** Merge the two smallest orders into one, at the earlier one's position; the earlier since (and its early flag) wins. */
function mergeSmallest(q: Queue): void {
  const at = (i: number): number => q.u[i] ?? 0;
  let a = 0;
  for (let i = 1; i < q.u.length; i++) if (at(i) < at(a)) a = i;
  let b = a === 0 ? 1 : 0;
  for (let i = 0; i < q.u.length; i++) if (i !== a && at(i) < at(b)) b = i;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const sa = q.s[lo] ?? 0, sb = q.s[hi] ?? 0;
  q.u[lo] = at(lo) + at(hi);
  q.s[lo] = Math.abs(sb) < Math.abs(sa) ? sb : sa;
  removeAt(q, hi);
}

/** Split the largest order into two equal halves that keep its since. False when none is big enough to split. */
function splitLargest(q: Queue): boolean {
  let big = 0;
  for (let i = 1; i < q.u.length; i++) if ((q.u[i] ?? 0) > (q.u[big] ?? 0)) big = i;
  const size = q.u[big] ?? 0;
  if (size < 2) return false;
  const half = Math.floor(size / 2);
  q.u[big] = size - half;
  q.u.splice(big + 1, 0, half);
  q.s.splice(big + 1, 0, q.s[big] ?? 0);
  return true;
}
