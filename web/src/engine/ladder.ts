import type { Coin, Trade, VenueId } from '../types';
import type { VenueBook } from '../book/venueBook';
import { binFor, binIndex } from '../book/grid';
import { VENUES, matchesScope, type MarketScope } from '../config';

export const LADDER_HALF = 40;
export const LADDER_SIZE = 2 * LADDER_HALF + 1;
const TRADED_S = 300;

export const ORDER_HALF = 15;
export const ORDER_TOP = 12;
/** `since` is when the order was first seen (ms), null when its age is unknown; `early`: it may have rested longer (since is then a lower bound). */
export type TopOrder = [usd: number, venue: number, since?: number | null, early?: boolean];
export interface BinOrders { top: TopOrder[]; rest: number }
export interface LadderOrders { lo: number; bids: (BinOrders | null)[]; asks: (BinOrders | null)[] }
export interface LadderBins { p0: number; bin: number; bids: number[]; asks: number[]; orders?: LadderOrders }

const VENUE_INDEX = new Map<VenueId, number>(VENUES.map((v, i) => [v.id, i]));

/** Running top ORDER_TOP orders of one bin side, plus the bin total. Only an order that makes the cut is allocated. */
interface Acc { top: TopOrder[]; total: number; n: number }

function accept(a: Acc, usd: number, venue: number, since: number | null, early: boolean) {
  a.total += usd;
  a.n++;
  const top = a.top;
  if (top.length >= ORDER_TOP && usd <= top[ORDER_TOP - 1]![0]) return;
  let k = top.length < ORDER_TOP ? top.length : ORDER_TOP - 1;
  if (top.length < ORDER_TOP) top.push([usd, venue, since, early]); else top[k] = [usd, venue, since, early];
  while (k > 0 && top[k - 1]![0] < usd) { const t = top[k - 1]!; top[k - 1] = top[k]!; top[k] = t; k--; }
}

function summarise(a: Acc): BinOrders | null {
  if (!a.n) return null;
  let kept = 0;
  for (const o of a.top) kept += o[0];
  return { top: a.top, rest: Math.max(0, a.total - kept) };
}

/** ±40 bins around mid, USD per bin, summed over the given books. Same bin size and flooring as the heat grid. */
export function ladderBins(books: Iterable<VenueBook>, coin: Coin, mid: number): LadderBins {
  const bin = binFor(coin), mid0 = binIndex(mid, bin), base = mid0 - LADDER_HALF, p0 = base * bin;
  const bids = new Array<number>(LADDER_SIZE).fill(0), asks = new Array<number>(LADDER_SIZE).fill(0);
  // Detail bins c-ORDER_HALF .. c+ORDER_HALF around the bin holding mid, clipped to the ladder.
  const c = mid0 - base;
  const lo = Math.max(0, c - ORDER_HALF), hi = Math.min(LADDER_SIZE - 1, c + ORDER_HALF);
  const n = Math.max(0, hi - lo + 1);
  const fresh = (): Acc[] => Array.from({ length: n }, () => ({ top: [], total: 0, n: 0 }));
  const found = { bid: fresh(), ask: fresh() };
  for (const book of books) {
    if (!book.ready) continue;
    const v = VENUE_INDEX.get(book.venue) ?? -1;
    for (const [side, cells] of [['bid', bids], ['ask', asks]] as const) {
      const into = found[side];
      for (const [px, size] of book.levels(side)) {
        const i = binIndex(px, bin) - base;
        if (i < 0 || i >= LADDER_SIZE) continue;
        cells[i]! += px * size;
        if (i < lo || i > hi) continue;
        const list = into[i - lo]!;
        const sizes = book.orders(side, px), stamps = book.orderStamps(side, px);
        for (let k = 0; k < sizes.length; k++) {
          const st = stamps?.[k];
          accept(list, px * sizes[k]!, v, st ? Math.abs(st) : null, st !== undefined && st < 0);
        }
      }
    }
  }
  return { p0, bin, bids, asks, orders: { lo, bids: found.bid.map(summarise), asks: found.ask.map(summarise) } };
}

/**
 * Taker buy/sell USD per price over the last 5 minutes, per venue. Keyed by absolute bin and by second, so it never
 * needs re-binning when the ladder recentres, and it holds at most 300 seconds.
 */
export class TradedRing {
  private slots = new Map<number, Map<VenueId, Map<number, [number, number]>>>();
  constructor(private bin: number, private clock: () => number = Date.now) {}

  add(trade: Trade) {
    const s = Math.floor(trade.t / 1000), now = Math.floor(this.clock() / 1000);
    if (s <= now - TRADED_S || s > now + 2) return;
    let slot = this.slots.get(s);
    if (!slot) this.slots.set(s, slot = new Map());
    let venue = slot.get(trade.venue);
    if (!venue) slot.set(trade.venue, venue = new Map());
    const key = binIndex(trade.px, this.bin);
    let cell = venue.get(key);
    if (!cell) venue.set(key, cell = [0, 0]);
    cell[trade.side === 'buy' ? 0 : 1] += trade.usd;
    if (this.slots.size > TRADED_S + 5) this.prune(now);
  }

  /** Arrays on the ladder's bins for one venue or all of them. */
  window(venue: VenueId | 'all', p0: number, now: number, scope: MarketScope = 'all') {
    this.prune(Math.floor(now / 1000));
    const buy = new Array<number>(LADDER_SIZE).fill(0), sell = new Array<number>(LADDER_SIZE).fill(0);
    const base = Math.round(p0 / this.bin);
    for (const slot of this.slots.values()) {
      for (const [v, cells] of slot) {
        if (!matchesScope(v, scope)) continue;
        if (venue !== 'all' && v !== venue) continue;
        for (const [key, [b, s]] of cells) {
          const i = key - base;
          if (i >= 0 && i < LADDER_SIZE) { buy[i]! += b; sell[i]! += s; }
        }
      }
    }
    return { tradedBuy: buy, tradedSell: sell };
  }

  private prune(nowS: number) {
    for (const s of this.slots.keys()) if (s <= nowS - TRADED_S) this.slots.delete(s);
  }
}
