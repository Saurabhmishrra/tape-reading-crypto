import { VENUES } from '../../config';

/** How much history the strip keeps. */
export const BUFFER_MS = 30 * 60_000;
export type StripMode = 'venue' | 'market';
export interface LaneMessage { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array }
export interface StripView { t0: number; t1: number }

const NV = VENUES.length;

/**
 * A ring of 250 ms buckets keyed by bucket index (start time / dt), 30 minutes deep.
 * Arrays are bucket-major: slot * VENUES.length + venueIndex, USD. Fixed size, so it cannot grow.
 */
export class LaneBuffer {
  private dt = 250;
  private cap = BUFFER_MS / 250;
  private buy = new Float32Array(this.cap * NV);
  private sell = new Float32Array(this.cap * NV);
  /** Bucket index held by each slot, or -1. */
  private stamp = new Float64Array(this.cap).fill(-1);
  private newest = -1;

  append(m: LaneMessage): void {
    if (m.dt !== this.dt) return;
    const first = Math.round(m.t0 / m.dt);
    for (let i = 0; i < m.n; i++) {
      const idx = first + i, slot = idx % this.cap, o = slot * NV, s = i * NV;
      if (this.stamp[slot] !== idx) { this.buy.fill(0, o, o + NV); this.sell.fill(0, o, o + NV); this.stamp[slot] = idx; }
      for (let v = 0; v < NV; v++) { this.buy[o + v]! += m.buy[s + v] ?? 0; this.sell[o + v]! += m.sell[s + v] ?? 0; }
      if (idx > this.newest) this.newest = idx;
    }
  }

  /** Forget buckets that ended before `now − 30 min`. */
  prune(now: number): void {
    const keepFrom = Math.floor((now - BUFFER_MS) / this.dt);
    for (let s = 0; s < this.cap; s++) { const st = this.stamp[s]!; if (st >= 0 && st < keepFrom) this.stamp[s] = -1; }
  }

  clear(): void { this.stamp.fill(-1); this.newest = -1; }

  size(): number {
    let n = 0;
    for (let s = 0; s < this.cap; s++) if (this.valid(this.stamp[s]!)) n++;
    return n;
  }

  private valid(idx: number): boolean { return idx >= 0 && idx > this.newest - this.cap; }

  /** Calls `fn` for each held bucket whose midpoint lies in [t0, t1). */
  each(t0: number, t1: number, fn: (tMid: number, slot: number) => void): void {
    const lo = Math.floor(t0 / this.dt) - 1, hi = Math.ceil(t1 / this.dt) + 1;
    for (let idx = Math.max(lo, this.newest - this.cap + 1); idx <= Math.min(hi, this.newest); idx++) {
      const slot = idx % this.cap;
      if (this.stamp[slot] !== idx) continue;
      const tMid = (idx + 0.5) * this.dt;
      if (tMid >= t0 && tMid < t1) fn(tMid, slot);
    }
  }

  /** Raw USD of one bucket for a venue, by slot (valid inside `each`). */
  buyAt(slot: number, v: number): number { return this.buy[slot * NV + v]!; }
  sellAt(slot: number, v: number): number { return this.sell[slot * NV + v]!; }
}

export const laneLabels = (mode: StripMode): string[] =>
  mode === 'market' ? ['Perps', 'Spot'] : VENUES.map(v => v.label);

/** Per lane, per pixel column: buy and sell USD. A bucket lands in the column that holds its midpoint. */
export function laneColumns(buf: LaneBuffer, view: StripView, plotWidth: number, mode: StripMode):
  { buy: Float32Array[]; sell: Float32Array[] } {
  const nx = Math.max(0, Math.ceil(plotWidth)), lanes = mode === 'market' ? 2 : NV;
  const buy = Array.from({ length: lanes }, () => new Float32Array(nx));
  const sell = Array.from({ length: lanes }, () => new Float32Array(nx));
  const span = view.t1 - view.t0;
  if (!(span > 0) || nx === 0) return { buy, sell };
  const laneOf = VENUES.map((v, i) => mode === 'market' ? (v.kind === 'perp' ? 0 : 1) : i);
  buf.each(view.t0, view.t1, (tMid, slot) => {
    const x = Math.floor((tMid - view.t0) / span * plotWidth);
    if (x < 0 || x >= nx) return;
    for (let v = 0; v < NV; v++) {
      const b = buf.buyAt(slot, v), s = buf.sellAt(slot, v), l = laneOf[v]!;
      if (b) buy[l]![x]! += b;
      if (s) sell[l]![x]! += s;
    }
  });
  return { buy, sell };
}

/** Cumulative (buy − sell) per column, summed over all lanes. */
export function netFlowColumns(c: { buy: Float32Array[]; sell: Float32Array[] }): Float32Array {
  const nx = c.buy[0]?.length ?? 0, out = new Float32Array(nx);
  let acc = 0;
  for (let i = 0; i < nx; i++) {
    for (let l = 0; l < c.buy.length; l++) acc += c.buy[l]![i]! - c.sell[l]![i]!;
    out[i] = acc;
  }
  return out;
}

/** Which of the sweep rules (x positions, ascending) get a label: one only when more than `gap` px past the last drawn. */
export function sweepLabelFlags(xs: number[], gap = 52): boolean[] {
  let last = -1e9;
  return xs.map(x => (x - last > gap ? (last = x, true) : false));
}

/** Log-scaled bar height: `max` at $2M and above. */
export const barHeight = (usd: number, max: number): number =>
  Math.min(max, max * Math.log1p(usd / 5e3) / Math.log1p(2e6 / 5e3));
