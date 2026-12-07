import type { VenueId } from '../types';
import type { BookMsg, Order } from '../feeds/types';
import { continuity, UNSEQUENCED } from './sync';

/**
 * Venues whose stream sends the best N levels and never deletes one that slides past the edge: the client keeps
 * the N nearest the mid. Without it stale far levels pile up and widen the live coverage edge (R22). Bitfinex
 * `len: 250` is not listed because it sends a count-0 delete for each level that leaves the range.
 */
export const MAX_DEPTH: Partial<Record<VenueId, number>> = { kraken_spot: 1000 };

export type BookSide = 'bid' | 'ask';

export interface BookState {
  venue: VenueId;
  bids: Order[];
  asks: Order[];
  t: number;
  lastSeq?: number;
  linked: boolean;
  needsSnapshot: boolean;
  extension: BookMsg | null;
  /** Outermost price the last snapshot covered on each side. */
  coverage?: { bid: number | null; ask: number | null };
}

export class VenueBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private cached: Partial<Record<BookSide, Order[]>> = {};
  private primary: Partial<Record<BookSide, Order[]>> = {};
  private extension: BookMsg | null = null;
  private lastSeq: number | undefined;
  private covBid: number | null = null;
  private covAsk: number | null = null;
  private linked = false;
  needsSnapshot = true;
  t = 0;

  constructor(readonly venue: VenueId) {}

  get ready() {
    return !this.needsSnapshot && this.linked && this.levels('bid').length > 0 && this.levels('ask').length > 0;
  }

  apply(m: BookMsg): 'ok' | 'gap' | 'ignored' {
    if (m.venue !== this.venue) return 'ignored';
    if (m.kind === 'snapshot') {
      if (!UNSEQUENCED.has(this.venue) && !Number.isSafeInteger(m.seq)) {
        this.clear();
        return 'gap';
      }
      this.bids.clear();
      this.asks.clear();
      // Binance only: coverage is what the snapshot showed (see coverage()).
      this.covBid = edge(m.bids, Math.min);
      this.covAsk = edge(m.asks, Math.max);
      this.needsSnapshot = false;
      this.linked = !this.venue.startsWith('binance_');
    } else {
      if (this.needsSnapshot) return 'ignored';
      const verdict = continuity(this.venue, m, this.lastSeq, this.linked);
      if (verdict === 'gap') this.clear();
      if (verdict !== 'ok') return verdict;
      this.linked = true;
    }
    this.assign(this.bids, m.bids);
    this.assign(this.asks, m.asks);
    this.trim();
    this.lastSeq = m.seq;
    this.t = m.t || Date.now();
    this.cached = {};
    this.primary = {};
    const bid = this.bestBid(), ask = this.bestAsk();
    if (bid && ask && bid >= ask) {
      this.clear();
      return 'gap';
    }
    return 'ok';
  }

  extend(msg: BookMsg | null) {
    if (this.extension === msg) return;
    this.extension = msg;
    this.cached = {};
  }

  clear() {
    this.bids.clear();
    this.asks.clear();
    this.cached = {};
    this.primary = {};
    this.extension = null;
    this.lastSeq = undefined;
    this.covBid = null;
    this.covAsk = null;
    this.needsSnapshot = true;
    this.linked = false;
    this.t = 0;
  }

  snapshot(): BookState {
    return { venue: this.venue, bids: [...this.bids], asks: [...this.asks], t: this.t,
      lastSeq: this.lastSeq, linked: this.linked, needsSnapshot: this.needsSnapshot, extension: this.extension,
      coverage: { bid: this.covBid, ask: this.covAsk } };
  }

  restore(state: BookState) {
    this.clear();
    this.assign(this.bids, state.bids);
    this.assign(this.asks, state.asks);
    this.t = state.t;
    this.lastSeq = state.lastSeq;
    this.linked = state.linked;
    this.needsSnapshot = state.needsSnapshot;
    this.extension = state.extension;
    // Older captures have no coverage: fall back to the outermost level restored.
    this.covBid = state.coverage ? state.coverage.bid : edge(state.bids, Math.min);
    this.covAsk = state.coverage ? state.coverage.ask : edge(state.asks, Math.max);
  }

  nativeLevels(side: BookSide) {
    if (!this.linked || this.needsSnapshot) return [];
    const bid = side === 'bid';
    return this.primary[side] ??= [...(bid ? this.bids : this.asks)].sort((a, b) => bid ? b[0] - a[0] : a[0] - b[0]);
  }

  levels(side: BookSide) {
    const native = this.nativeLevels(side);
    if (!this.extension || !native.length) return native;
    if (this.cached[side]) return this.cached[side];
    const bid = side === 'bid', top = native.slice();
    const edge = top.at(-1)?.[0];
    if (this.extension && edge != null) {
      const tail = bid ? this.extension.bids : this.extension.asks;
      top.push(...tail.filter(([px, size]) => size > 0 && (bid ? px < edge : px > edge))
        .sort((a, b) => bid ? b[0] - a[0] : a[0] - b[0]));
    }
    this.cached[side] = top;
    return top;
  }

  bestBid() { return this.levels('bid')[0]?.[0] ?? null; }
  bestAsk() { return this.levels('ask')[0]?.[0] ?? null; }
  mid() {
    const bid = this.bestBid(), ask = this.bestAsk();
    return bid === null || ask === null ? null : (bid + ask) / 2;
  }

  /**
   * Price edges the book covers contiguously (R22).
   * Binance perp and spot: what the last snapshot showed. Their diff stream can carry levels past the
   * depth-limited REST snapshot, so a far diff level does not widen it and a deleted edge does not shrink it.
   * Every other venue's stream maintains the whole book, so coverage is the live outermost level on each side.
   * Either way the supplement (OKX perp full book) extends it where it reaches past.
   */
  coverage(): { bid: number | null; ask: number | null } {
    let bid: number | null, ask: number | null;
    if (this.venue === 'binance_perp' || this.venue === 'binance_spot') {
      bid = this.covBid;
      ask = this.covAsk;
    } else {
      bid = this.nativeLevels('bid').at(-1)?.[0] ?? null;
      ask = this.nativeLevels('ask').at(-1)?.[0] ?? null;
    }
    if (this.extension && bid !== null && ask !== null) {
      for (const [px, size] of this.extension.bids) if (size > 0 && px < bid) bid = px;
      for (const [px, size] of this.extension.asks) if (size > 0 && px > ask) ask = px;
    }
    return { bid, ask };
  }

  /**
   * R37: true when mid is within a quarter of the covered span of either frozen edge. Binance perp and spot only:
   * their coverage is frozen at the REST snapshot, so a drifting mid runs out of covered range until a new one lands.
   */
  nearSnapshotEdge(): boolean {
    if (this.venue !== 'binance_perp' && this.venue !== 'binance_spot') return false;
    const mid = this.mid();
    if (!this.ready || mid === null || this.covBid === null || this.covAsk === null) return false;
    const guard = (this.covAsk - this.covBid) / 4;
    return this.covAsk - mid < guard || mid - this.covBid < guard;
  }

  reach() {
    const mid = this.mid(), { bid, ask } = this.coverage();
    if (mid === null || bid === null || ask === null) return { bid: 0, ask: 0 };
    return { bid: Math.max(0, (mid - bid) / mid * 10_000), ask: Math.max(0, (ask - mid) / mid * 10_000) };
  }

  private trim() {
    const cap = MAX_DEPTH[this.venue];
    if (cap === undefined) return;
    for (const [side, worst] of [[this.bids, Math.min], [this.asks, Math.max]] as const) {
      // An update adds a few levels at most, so dropping the outermost one at a time is cheap.
      while (side.size > cap) {
        let out = Number.NaN;
        for (const px of side.keys()) out = Number.isNaN(out) ? px : worst(out, px);
        side.delete(out);
      }
    }
  }

  private assign(side: Map<number, number>, delta: Order[]) {
    for (const [px, size] of delta) {
      if (size === 0) side.delete(px);
      else side.set(px, size);
    }
  }
}

function edge(levels: Order[], pick: (...n: number[]) => number) {
  const prices = levels.filter(([, size]) => size > 0).map(([px]) => px);
  return prices.length ? prices.reduce((a, b) => pick(a, b)) : null;
}
