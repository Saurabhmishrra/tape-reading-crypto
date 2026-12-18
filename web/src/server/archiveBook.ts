import { binIndex } from '../book/grid';
import { continuity, UNSEQUENCED } from '../book/sync';
import type { BookSide } from '../book/venueBook';
import type { BookMsg, Order } from '../feeds/types';
import type { VenueId } from '../types';

/** The catalog needs only prices and quantities. Store sorted pairs in one packed buffer per side,
 * avoiding both a hash table and a second ordered copy of hundreds of thousands of levels. */
class PackedSide {
  private data = new Float64Array(0);
  private n = 0;
  constructor(private bid: boolean) {}

  get best() { return this.n ? this.data[0]! : null; }
  get edge() { return this.n ? this.data[2 * this.n - 2]! : null; }

  private reserve(size: number) {
    if (this.data.length >= size * 2) return;
    const next = new Float64Array(Math.max(32, size * 2, Math.ceil(this.data.length * 1.25)));
    next.set(this.data);
    this.data = next;
  }

  apply(rows: Order[], reset: boolean) {
    if (reset) { this.n = 0; this.reserve(rows.length); }
    for (const [price, qty] of rows) {
      // Sorted snapshots can append directly into the reserved buffer. Out-of-order
      // levels, duplicates and deletions still use the normal update path.
      if (reset && qty && (!this.n || (this.bid ? price < this.edge! : price > this.edge!))) {
        this.data[2 * this.n] = price;
        this.data[2 * this.n + 1] = qty;
        this.n++;
        continue;
      }
      let lo = 0, hi = this.n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1, p = this.data[2 * mid]!;
        if (this.bid ? p > price : p < price) lo = mid + 1;
        else hi = mid;
      }
      const at = lo * 2;
      const found = lo < this.n && this.data[at] === price;
      if (!qty) {
        if (found) {
          this.data.copyWithin(at, at + 2, this.n * 2);
          this.n--;
        }
        continue;
      }
      if (!found) {
        this.reserve(this.n + 1);
        if (lo < this.n) this.data.copyWithin(at + 2, at, this.n * 2);
        this.n++;
      }
      this.data[at] = price;
      this.data[at + 1] = qty;
    }
  }

  // No per-level tuple allocations when sampling the full catalog every second.
  accumulate(cells: Float32Array, bin: number, base: number) {
    for (let i = 0; i < this.n * 2; i += 2) {
      const px = this.data[i]!;
      const index = binIndex(px, bin) - base;
      if (index >= 0 && index < cells.length) cells[index] = cells[index]! + px * this.data[i + 1]!;
      else if (this.bid ? index < 0 : index >= cells.length) break;
    }
  }

  *[Symbol.iterator](): IterableIterator<Order> {
    for (let i = 0; i < this.n * 2; i += 2) yield [this.data[i]!, this.data[i + 1]!];
  }
}

/** Perpetual archive streams use complete snapshots or sequenced deltas, never REST supplements. */
export class ArchiveBook {
  private bids = new PackedSide(true);
  private asks = new PackedSide(false);
  private linked = false;
  private last?: number;
  precision?: BookMsg['precision'];

  constructor(readonly venue: VenueId) {}

  get ready() { return this.linked && this.bids.best !== null && this.asks.best !== null; }
  levels(side: BookSide): Iterable<Order> { return side === 'bid' ? this.bids : this.asks; }
  accumulate(side: BookSide, cells: Float32Array, bin: number, base: number) {
    (side === 'bid' ? this.bids : this.asks).accumulate(cells, bin, base);
  }
  coverage() { return { bid: this.bids.edge, ask: this.asks.edge }; }
  mid() { return this.ready ? (this.bids.best! + this.asks.best!) / 2 : null; }

  apply(m: BookMsg): 'ok' | 'ignored' | 'gap' {
    if (m.venue !== this.venue) return 'ignored';
    if (m.invalidDepth || m.checksum || (!UNSEQUENCED.has(this.venue) && !Number.isSafeInteger(m.seq))) {
      this.linked = false;
      return 'gap';
    }
    const reset = m.kind === 'snapshot';
    if (!reset) {
      if (!this.linked || m.venue === 'binance_perp') return 'ignored';
      const verdict = continuity(this.venue, m, this.last, true);
      if (verdict === 'gap') this.linked = false;
      if (verdict !== 'ok') return verdict;
    } else {
      this.precision = m.precision;
      this.linked = this.venue !== 'binance_perp' || m.partialBook === true;
    }
    this.bids.apply(m.bids, reset);
    this.asks.apply(m.asks, reset);
    this.last = m.seq;
    if (this.ready && this.bids.best! >= this.asks.best!) {
      this.linked = false;
      return 'gap';
    }
    return 'ok';
  }
}
