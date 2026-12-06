import type { Coin, Trade, VenueId } from '../types';
import type { VenueBook } from '../book/venueBook';
import { binFor } from '../book/grid';

export const LADDER_HALF = 40;
export const LADDER_SIZE = 2 * LADDER_HALF + 1;
const TRADED_S = 300;

export interface LadderBins { p0: number; bin: number; bids: number[]; asks: number[] }

/** ±40 bins around mid, USD per bin, summed over the given books. Same bin size and flooring as the heat grid. */
export function ladderBins(books: Iterable<VenueBook>, coin: Coin, mid: number): LadderBins {
  const bin = binFor(coin), p0 = Math.floor(mid / bin) * bin - LADDER_HALF * bin;
  const bids = new Array<number>(LADDER_SIZE).fill(0), asks = new Array<number>(LADDER_SIZE).fill(0);
  for (const book of books) {
    if (!book.ready) continue;
    for (const [side, cells] of [['bid', bids], ['ask', asks]] as const) {
      for (const [px, size] of book.levels(side)) {
        const i = Math.floor((px - p0) / bin);
        if (i >= 0 && i < LADDER_SIZE) cells[i]! += px * size;
      }
    }
  }
  return { p0, bin, bids, asks };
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
    const key = Math.floor(trade.px / this.bin);
    let cell = venue.get(key);
    if (!cell) venue.set(key, cell = [0, 0]);
    cell[trade.side === 'buy' ? 0 : 1] += trade.usd;
    if (this.slots.size > TRADED_S + 5) this.prune(now);
  }

  /** Arrays on the ladder's bins for one venue or all of them. */
  window(venue: VenueId | 'all', p0: number, now: number) {
    this.prune(Math.floor(now / 1000));
    const buy = new Array<number>(LADDER_SIZE).fill(0), sell = new Array<number>(LADDER_SIZE).fill(0);
    const base = Math.round(p0 / this.bin);
    for (const slot of this.slots.values()) {
      for (const [v, cells] of slot) {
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
