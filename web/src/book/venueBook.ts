import type { VenueId } from '../types';
import type { BookMsg, Order } from '../feeds/types';
import { continuity } from './sync';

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
}

export class VenueBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private cached: Partial<Record<BookSide, Order[]>> = {};
  private primary: Partial<Record<BookSide, Order[]>> = {};
  private extension: BookMsg | null = null;
  private lastSeq: number | undefined;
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
      if (this.venue !== 'coinbase_spot' && this.venue !== 'hyperliquid_perp' && !Number.isSafeInteger(m.seq)) {
        this.clear();
        return 'gap';
      }
      this.bids.clear();
      this.asks.clear();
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
    this.needsSnapshot = true;
    this.linked = false;
    this.t = 0;
  }

  snapshot(): BookState {
    return { venue: this.venue, bids: [...this.bids], asks: [...this.asks], t: this.t,
      lastSeq: this.lastSeq, linked: this.linked, needsSnapshot: this.needsSnapshot, extension: this.extension };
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

  reach() {
    const mid = this.mid();
    if (mid === null) return { bid: 0, ask: 0 };
    return { bid: (mid - this.levels('bid').at(-1)![0]) / mid * 10_000,
      ask: (this.levels('ask').at(-1)![0] - mid) / mid * 10_000 };
  }

  private assign(side: Map<number, number>, delta: Order[]) {
    for (const [px, size] of delta) {
      if (size === 0) side.delete(px);
      else side.set(px, size);
    }
  }
}
