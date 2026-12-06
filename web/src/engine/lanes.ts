import type { Trade } from '../types';
import { VENUES } from '../config';

export const LANE_DT = 250;
const FUTURE_SLACK_MS = 2000;
const MAX_UNDRAINED_MS = 2000;

export interface LaneChunk { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array }

/**
 * USD per 250 ms bucket per venue, every trade counted. Only completed buckets leave through `drain`.
 * Late trades land in the oldest undrained bucket; a trade stamped over 2 s ahead lands in the current one.
 * Undrained history is capped at 2 s (older buckets fold into the oldest kept one), so memory is constant.
 */
export class LaneBuckets {
  private buckets = new Map<number, Float64Array>();
  private next: number | null = null;
  private index = new Map(VENUES.map((v, i) => [v.id, i]));
  constructor(private clock: () => number = Date.now) {}

  add(trade: Trade) {
    const v = this.index.get(trade.venue);
    if (v === undefined) return;
    const now = this.clock(), cur = floor(now);
    let start = trade.t > now + FUTURE_SLACK_MS ? cur : floor(trade.t);
    if (this.next === null) this.next = Math.min(start, cur);
    this.compact(cur);
    if (start < this.next) start = this.next;
    let b = this.buckets.get(start);
    if (!b) this.buckets.set(start, b = new Float64Array(VENUES.length * 2));
    b[v * 2 + (trade.side === 'buy' ? 0 : 1)]! += trade.usd;
  }

  drain(now: number): LaneChunk {
    const cur = floor(now), V = VENUES.length;
    if (this.next === null) this.next = cur;
    this.compact(cur);
    const t0 = this.next, n = Math.max(0, (cur - t0) / LANE_DT);
    const buy = new Float32Array(n * V), sell = new Float32Array(n * V);
    for (let i = 0; i < n; i++) {
      const start = t0 + i * LANE_DT, b = this.buckets.get(start);
      if (!b) continue;
      this.buckets.delete(start);
      for (let v = 0; v < V; v++) { buy[i * V + v] = b[v * 2]!; sell[i * V + v] = b[v * 2 + 1]!; }
    }
    this.next = Math.max(this.next, cur);
    return { t0, dt: LANE_DT, n, buy, sell };
  }

  /** Folds buckets older than the 2 s cap into the oldest bucket kept. */
  private compact(cur: number) {
    if (this.next === null) return;
    const floorAt = cur - MAX_UNDRAINED_MS;
    if (this.next >= floorAt) return;
    const merged = new Float64Array(VENUES.length * 2);
    for (const [start, b] of this.buckets) {
      if (start >= floorAt) continue;
      for (let i = 0; i < merged.length; i++) merged[i]! += b[i]!;
      this.buckets.delete(start);
    }
    this.next = floorAt;
    const existing = this.buckets.get(floorAt);
    if (existing) for (let i = 0; i < merged.length; i++) existing[i]! += merged[i]!;
    else this.buckets.set(floorAt, merged);
  }
}

const floor = (t: number) => Math.floor(t / LANE_DT) * LANE_DT;
