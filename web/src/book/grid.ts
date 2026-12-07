import type { Coin, GridColumn } from '../types';
import type { BookSide, VenueBook } from './venueBook';
import { marketFor } from '../data/markets';

/** Heat grid and ladder bin: $10 for BTC, $0.5 for ETH. */
export function binFor(coin: Coin) {
  if (coin === 'BTC') return 10;
  if (coin === 'ETH') return 0.5;
  const mark = marketFor(coin)?.price ?? 1;
  const step = 10 ** Math.floor(Math.log10(mark * .0003));
  return step * Math.max(1, Math.round(mark * .0003 / step));
}

export function aggregate(books: Iterable<VenueBook>, coin: Coin, mid: number, t: number): GridColumn {
  const bin = binFor(coin);
  const p0 = Math.floor(mid * .95 / bin) * bin;
  const size = Math.ceil((mid * 1.05 - p0) / bin);
  const bids = new Float32Array(size), asks = new Float32Array(size);
  let low = mid, high = mid;
  for (const book of books) {
    if (!book.ready) continue;
    for (const [side, cells] of [['bid', bids], ['ask', asks]] as [BookSide, Float32Array][]) {
      const levels = book.levels(side);
      const edge = book.coverage()[side];
      if (edge !== null) {
        low = Math.min(low, edge);
        high = Math.max(high, edge);
      }
      for (const [px, size] of levels) {
        const idx = Math.floor((px - p0) / bin);
        if (idx >= 0 && idx < cells.length) cells[idx] = cells[idx]! + px * size;
      }
    }
  }
  return { t, p0, bin, bids, asks, reach: [low, high] };
}
