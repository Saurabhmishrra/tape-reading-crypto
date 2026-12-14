import type { VenueId } from '../types';
import type { BookMsg, Order } from '../feeds/types';
import { crc32 } from './checksum';
import { continuity, UNSEQUENCED } from './sync';
import { OrderGuess } from './orderGuess';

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
  precision?: BookMsg['precision'];
  checksum?: { bids: [number, string][]; asks: [number, string][] };
  coverage?: { bid: number | null; ask: number | null };
}

export class VenueBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private checksum?: { bids: Map<number, string>; asks: Map<number, string> };
  private cached: Partial<Record<BookSide, Order[]>> = {};
  private primary: Partial<Record<BookSide, Order[]>> = {};
  private extension: BookMsg | null = null;
  /** Extension size by price, built on first lookup; dropped when the extension changes. */
  private extSizes: Partial<Record<BookSide, Map<number, number>>> = {};
  private lastSeq: number | undefined;
  private covBid: number | null = null;
  private covAsk: number | null = null;
  private linked = false;
  needsSnapshot = true;
  t = 0;
  precision?: BookMsg['precision'];

  /** Guessed individual orders per price; null when the guess is switched off. */
  private guess: OrderGuess | null;

  constructor(readonly venue: VenueId, opts?: { guess?: boolean }) {
    this.guess = opts?.guess === false ? null : new OrderGuess();
  }

  get ready() {
    return !this.needsSnapshot && this.linked && this.bids.size > 0 && this.asks.size > 0;
  }

  /**
   * Outermost price visible on a side before an update: Binance's frozen snapshot coverage, else the outermost
   * level the book holds now. null when there is none. A delta only needs it when it adds a price, so it is
   * worked out lazily (`adds`).
   */
  private visibleEdge(side: BookSide): number | null {
    if (this.venue.startsWith('binance_')) return side === 'bid' ? this.covBid : this.covAsk;
    const edge = this.primary[side]?.at(-1);
    if (edge) return edge[0];
    const pick = side === 'bid' ? Math.min : Math.max;
    let out: number | null = null;
    for (const px of (side === 'bid' ? this.bids : this.asks).keys()) out = out === null ? px : pick(out, px);
    return out;
  }

  apply(m: BookMsg): 'ok' | 'gap' | 'checksum' | 'ignored' {
    if (m.venue !== this.venue) return 'ignored';
    if (m.invalidDepth) { this.clear(); return 'gap'; }
    let before: { bid: number | null; ask: number | null } | undefined;
    if (this.guess) {
      const adds = (levels: Order[], held: Map<number, number>) => levels.some(([px, size]) => size > 0 && !held.has(px));
      if (m.kind === 'snapshot' || adds(m.bids, this.bids) || adds(m.asks, this.asks)) {
        before = { bid: this.visibleEdge('bid'), ask: this.visibleEdge('ask') };
      }
    }
    if (m.kind === 'snapshot') {
      if (!UNSEQUENCED.has(this.venue) && !Number.isSafeInteger(m.seq)) {
        this.clear();
        return 'gap';
      }
      this.bids.clear();
      this.asks.clear();
      this.checksum = m.checksum ? { bids: new Map(), asks: new Map() } : undefined;
      // Binance only: coverage is what the snapshot showed (see coverage()).
      this.covBid = edge(m.bids, Math.min);
      this.covAsk = edge(m.asks, Math.max);
      this.precision = m.precision;
      this.needsSnapshot = false;
      // A self-contained partial-depth stream has no REST-to-delta handoff.
      this.linked = !this.venue.startsWith('binance_') || m.partialBook === true;
    } else {
      if (this.needsSnapshot) return 'ignored';
      const verdict = continuity(this.venue, m, this.lastSeq, this.linked);
      if (verdict === 'gap') this.clear();
      if (verdict !== 'ok') return verdict;
      this.linked = true;
    }
    this.assign(this.bids, m.bids, this.checksum?.bids, m.checksum?.bids);
    this.assign(this.asks, m.asks, this.checksum?.asks, m.checksum?.asks);
    if (m.kind === 'snapshot' || MAX_DEPTH[this.venue] !== undefined) {
      // A trim can remove a price absent from the delta.
      this.primary = {};
    } else {
      this.patchSide('bid', m.bids, this.bids);
      this.patchSide('ask', m.asks, this.asks);
    }
    this.trim();
    if (this.guess) {
      // Receipt time, so ages share the page's clock whatever the venue's own timestamps say.
      const now = Date.now();
      // A stored capture can hold a non-Map here (older ones saved `{}`); treat that as no counts.
      const bidCounts = m.counts?.bids instanceof Map ? m.counts.bids : undefined;
      const askCounts = m.counts?.asks instanceof Map ? m.counts.asks : undefined;
      if (m.kind === 'snapshot') {
        this.guess.sync('bid', this.bids, now, bidCounts, before?.bid ?? null);
        this.guess.sync('ask', this.asks, now, askCounts, before?.ask ?? null);
      } else {
        for (const [px] of m.bids) this.guess.set('bid', px, this.bids.get(px) ?? 0, now, bidCounts?.get(px), before?.bid ?? null);
        for (const [px] of m.asks) this.guess.set('ask', px, this.asks.get(px) ?? 0, now, askCounts?.get(px), before?.ask ?? null);
      }
    }
    this.lastSeq = m.seq;
    this.t = m.t || Date.now();
    this.cached = {};
    if (m.checksum && !this.matchesChecksum(m.checksum.expected)) {
      this.clear();
      return 'checksum';
    }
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
    this.extSizes = {};
    this.cached = {};
  }

  clear() {
    this.bids.clear();
    this.asks.clear();
    this.cached = {};
    this.primary = {};
    this.extension = null;
    this.extSizes = {};
    this.checksum = undefined;
    this.guess?.reset();
    this.lastSeq = undefined;
    this.covBid = null;
    this.covAsk = null;
    this.needsSnapshot = true;
    this.linked = false;
    this.t = 0;
    this.precision = undefined;
  }

  snapshot(): BookState {
    return { venue: this.venue, bids: [...this.bids], asks: [...this.asks], t: this.t,
      lastSeq: this.lastSeq, linked: this.linked, needsSnapshot: this.needsSnapshot, extension: this.extension,
      coverage: { bid: this.covBid, ask: this.covAsk }, precision: this.precision,
      ...(this.checksum && { checksum: { bids: [...this.checksum.bids], asks: [...this.checksum.asks] } }) };
  }

  restore(state: BookState) {
    this.clear();
    this.assign(this.bids, state.bids);
    this.assign(this.asks, state.asks);
    this.guess?.load('bid', this.bids, state.t || Date.now());
    this.guess?.load('ask', this.asks, state.t || Date.now());
    this.t = state.t;
    this.precision = state.precision;
    this.lastSeq = state.lastSeq;
    this.linked = state.linked;
    this.needsSnapshot = state.needsSnapshot;
    this.extension = state.extension;
    this.extSizes = {};
    if (state.checksum) this.checksum = { bids: new Map(state.checksum.bids), asks: new Map(state.checksum.asks) };
    // Older captures have no coverage: fall back to the outermost level restored.
    this.covBid = state.coverage ? state.coverage.bid : edge(state.bids, Math.min);
    this.covAsk = state.coverage ? state.coverage.ask : edge(state.asks, Math.max);
  }

  /** Patch a sorted side in price order. Published arrays and their tuples can still be in use by flow analysis. */
  private patchSide(side: BookSide, delta: Order[], held: Map<number, number>) {
    const old = this.primary[side];
    if (!old || !delta.length) return;
    // Bulk replacement is cheaper to rebuild once than to shift the same tail hundreds of times.
    if (delta.length > old.length / 2) { delete this.primary[side]; return; }
    const bid = side === 'bid';
    let rows = old;
    for (const [px] of delta) {
      const size = held.get(px); // final size also handles repeated prices within one message
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (bid ? rows[mid]![0] > px : rows[mid]![0] < px) lo = mid + 1;
        else hi = mid;
      }
      const found = rows[lo]?.[0] === px;
      if (found ? rows[lo]![1] === size : size === undefined) continue;
      if (rows === old) rows = old.slice();
      if (size === undefined) rows.splice(lo, 1);
      else if (found) rows[lo] = [px, size];
      else rows.splice(lo, 0, [px, size]);
    }
    this.primary[side] = rows;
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

  /**
   * Guessed order sizes (coin units, queue order) at a price the book holds. A price only the OKX extension
   * supplies, or any price while the guess is off, is one order. A price the book does not hold gives [].
   */
  orders(side: BookSide, px: number): readonly number[] {
    if (!this.linked || this.needsSnapshot) return [];
    const bid = side === 'bid';
    const size = (bid ? this.bids : this.asks).get(px);
    if (size !== undefined) return this.guess?.orders(side, px) ?? [size];
    if (!this.extension) return [];
    let sizes = this.extSizes[side];
    if (!sizes) {
      sizes = this.extSizes[side] = new Map();
      // The first positive entry for a price wins, as the old linear scan did.
      for (const [p, s] of bid ? this.extension.bids : this.extension.asks) if (s > 0 && !sizes.has(p)) sizes.set(p, s);
    }
    const extra = sizes.get(px);
    return extra === undefined ? [] : [extra];
  }

  /**
   * Age stamps for `orders(side, px)`, same order: `since` ms, or `-since` where the order's true start is unknown.
   * undefined when the sizes have no known age: a price only the OKX extension supplies, a book with the guess off,
   * or a price the book does not hold.
   */
  orderStamps(side: BookSide, px: number): readonly number[] | undefined {
    if (!this.linked || this.needsSnapshot || !this.guess) return undefined;
    return this.guess.stamps(side, px);
  }

  bestBid() { return this.nativeLevels('bid')[0]?.[0] ?? null; }
  bestAsk() { return this.nativeLevels('ask')[0]?.[0] ?? null; }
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
    for (const [side, worst, digits] of [[this.bids, Math.min, this.checksum?.bids], [this.asks, Math.max, this.checksum?.asks]] as const) {
      // An update adds a few levels at most, so dropping the outermost one at a time is cheap.
      while (side.size > cap) {
        let out = Number.NaN;
        for (const px of side.keys()) out = Number.isNaN(out) ? px : worst(out, px);
        side.delete(out);
        digits?.delete(out);
        this.guess?.drop(side === this.bids ? 'bid' : 'ask', out);
      }
    }
  }

  private matchesChecksum(expected: number) {
    if (!this.checksum || expected < 0 || expected > 0xffffffff) return false;
    let text = '';
    for (const [side, digits] of [['ask', this.checksum.asks], ['bid', this.checksum.bids]] as const) {
      for (const [price] of this.nativeLevels(side).slice(0, 10)) {
        const encoded = digits.get(price);
        if (encoded === undefined) return false;
        text += encoded;
      }
    }
    return crc32(text) === expected;
  }

  private assign(side: Map<number, number>, delta: Order[], digits?: Map<number, string>, encoded?: string[]) {
    for (let index = 0; index < delta.length; index++) {
      const [px, size] = delta[index]!;
      if (size === 0) {
        side.delete(px);
        digits?.delete(px);
      } else {
        side.set(px, size);
        const value = encoded?.[index];
        if (value !== undefined) digits?.set(px, value);
        else digits?.delete(px);
      }
    }
  }
}

function edge(levels: Order[], pick: (...n: number[]) => number) {
  const prices = levels.filter(([, size]) => size > 0).map(([px]) => px);
  return prices.length ? prices.reduce((a, b) => pick(a, b)) : null;
}
