import type { Coin, GridColumn } from '../types';
import type { BookSide, VenueBook } from './venueBook';
import { marketFor } from '../data/markets';
import { nSigFigsFor } from '../config';

/** Heat grid and ladder bin: $10 for BTC, $0.5 for ETH. */
export function binFor(coin: Coin) {
  if (coin === 'BTC') return 10;
  if (coin === 'ETH') return 0.5;
  const mark = marketFor(coin)?.price ?? 1;
  const step = 10 ** Math.floor(Math.log10(mark * .0003));
  return step * Math.max(1, Math.round(mark * .0003 / step));
}

/**
 * The one price-to-row rule for the grid, ladder and traded ring. The 1e-9 absorbs floating-point error at an exact decimal
 * boundary (151.25 / 0.05 can land a hair under 3025); row indices stay below ~1e5, where that error is ~1e-11.
 */
export const binIndex = (px: number, bin: number) => Math.floor(px / bin + 1e-9);

type HeatBook = Pick<VenueBook, 'ready' | 'precision' | 'coverage'> & {
  levels(side: BookSide): Iterable<[number, number]>;
  accumulate?(side: BookSide, cells: Float32Array, bin: number, base: number): void;
};

export function aggregate(books: Iterable<HeatBook>, coin: Coin, mid: number, t: number): GridColumn {
  const bin = binFor(coin);
  const base = binIndex(mid * .95, bin), p0 = base * bin;
  const size = Math.ceil((mid * 1.05 - p0) / bin);
  const bids = new Float32Array(size), asks = new Float32Array(size);
  const sigFigs = nSigFigsFor(coin);
  let low = mid, high = mid;
  for (const book of books) {
    if (!book.ready) continue;
    for (const [side, cells] of [['bid', bids], ['ask', asks]] as [BookSide, Float32Array][]) {
      const edge = book.coverage()[side];
      // Hyperliquid's rounded levels are buckets (bids floored, asks ceiled): spread each over the rows it covers.
      const rounded = book.precision === 'rounded';
      if (edge !== null) {
        low = Math.min(low, edge);
        high = Math.max(high, edge);
      }
      if (!rounded && book.accumulate) {
        book.accumulate(side, cells, bin, base);
        continue;
      }
      for (const [px, size] of book.levels(side)) {
        const step = rounded ? bucketStep(px, sigFigs) : 0;
        if (step === 0 || !spread(cells, px, size, side === 'bid', step, mid, p0, bin)) {
          const idx = binIndex(px, bin) - base;
          if (idx >= 0 && idx < cells.length) cells[idx] = cells[idx]! + px * size;
        }
      }
    }
  }
  return { t, p0, bin, bids, asks, reach: [low, high] };
}

/** Width of the price bucket a rounded level stands for: 10^(floor(log10 p) - n + 1). */
const bucketStep = (px: number, n: number) => px > 0 ? 10 ** (Math.floor(Math.log10(px)) - n + 1) : 0;

/**
 * Spreads a rounded bucket's USD over the rows it covers, in proportion to each row's overlap with the bucket:
 * bids [px, px + step), asks (px - step, px], clipped at the mid. Returns false when clipping leaves no span.
 */
function spread(cells: Float32Array, px: number, size: number, bid: boolean, step: number, mid: number,
  p0: number, bin: number) {
  const lo = bid ? px : Math.max(px - step, mid), hi = bid ? Math.min(px + step, mid) : px;
  const span = hi - lo;
  if (!(span > 0)) return false;
  const usd = px * size / span;
  const first = Math.max(0, binIndex(lo, bin) - Math.round(p0 / bin));
  const last = Math.min(cells.length - 1, Math.ceil((hi - p0) / bin - 1e-9) - 1);
  for (let i = first; i <= last; i++) {
    const a = Math.max(lo, p0 + i * bin), b = Math.min(hi, p0 + (i + 1) * bin);
    if (b > a) cells[i] = cells[i]! + usd * (b - a);
  }
  return true;
}
