import { binFor, binIndex } from '../book/grid';
import type { BookSide, VenueBook } from '../book/venueBook';
import type { Coin, VenueId } from '../types';

export interface PriceQueue { venue: VenueId | 'demo'; price: number; usd: number[] }

/** Take a detached snapshot on request. Never pool different prices or venues into one queue. */
export function queuesAt(books: Iterable<VenueBook>, coin: Coin, side: BookSide, price: number) {
  const bin = binFor(coin), target = binIndex(price, bin), rows: PriceQueue[] = [];
  for (const b of books) {
    if (!b.ready) continue;
    for (const [px] of b.levels(side)) {
      if (binIndex(px, bin) !== target) continue;
      const usd = b.orders(side, px).map(size => px * size);
      if (usd.length) rows.push({ venue: b.venue, price: px, usd });
    }
  }
  const sign = side === 'bid' ? -1 : 1;
  return rows.sort((a, b) => sign * (a.price - b.price) || a.venue.localeCompare(b.venue));
}

/** Deterministic one-dimensional k-means. Preserve inferred arrival order for the display. */
export function queueStats(usd: readonly number[]) {
  if (!usd.length) return null;
  const sorted = [...usd].sort((a, b) => a - b);
  const distinct = [...new Set(sorted)];
  let centres = distinct.length <= 3 ? distinct : [distinct[0]!, distinct[Math.floor(distinct.length / 2)]!, distinct.at(-1)!];
  const nearest = (v: number) => {
    let k = 0;
    for (let i = 1; i < centres.length; i++) if (Math.abs(centres[i]! - v) < Math.abs(centres[k]! - v)) k = i;
    return k;
  };
  for (let pass = 0; pass < 32; pass++) {
    const sum = centres.map(() => 0), n = centres.map(() => 0);
    for (const v of usd) { const k = nearest(v); sum[k]! += v; n[k]!++; }
    const next = centres.map((v, k) => n[k] ? sum[k]! / n[k]! : v);
    if (next.every((v, k) => v === centres[k])) break;
    centres = next;
  }
  const labels = centres.length === 1 ? ['Equal'] : centres.length === 2 ? ['Small', 'Large'] : ['Small', 'Medium', 'Large'];
  const total = usd.reduce((a, b) => a + b, 0), mid = Math.floor(usd.length / 2);
  return { total, mean: total / usd.length, max: sorted.at(-1)!,
    median: (sorted[mid]! + sorted[Math.floor((usd.length - 1) / 2)]!) / 2,
    groups: usd.map(v => labels[nearest(v)]!) };
}
