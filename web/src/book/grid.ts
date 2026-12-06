import type { Coin, GridColumn } from '../types';
import type { BookSide, VenueBook } from './venueBook';

export function aggregate(books: Iterable<VenueBook>, coin: Coin, mid: number, t: number): GridColumn {
  const bin = coin === 'BTC' ? 10 : 0.5;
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
