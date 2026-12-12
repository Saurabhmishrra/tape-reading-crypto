import type { Coin, Trade, VenueId } from '../types';
import { VENUES } from '../config';

export interface Sweep { t: number; side: 'buy' | 'sell'; usd: number; venues: VenueId[]; pxFrom: number; pxTo: number; prints: number;
  /** Only USD-quoted venues printed: the range is not usable for hits. */
  usdOnly?: boolean }

export const SWEEP_WINDOW_MS = 100;
export const SWEEP_GRACE_MS = 500;
const MAX_AGE_MS = 5000;
const FUTURE_FRAME_MS = 2000;
const SWEEP_USD = { BTC: { multi: 250_000, single: 1_000_000 }, ETH: { multi: 100_000, single: 400_000 },
  other: { multi: 50_000, single: 200_000 } };

/** Mark size for a sweep: 0 below 2x the coin's multi-venue threshold, 1 below 8x, 2 from there. */
export function sweepStep(coin: Coin, usd: number): 0 | 1 | 2 {
  const { multi } = SWEEP_USD[coin === 'BTC' || coin === 'ETH' ? coin : 'other'];
  return usd < 2 * multi ? 0 : usd < 8 * multi ? 1 : 2;
}

type Side = Trade['side'];
interface Totals { first: number; extreme: number; usd: number; count: number }
const venueOrder = VENUES.map(v => v.id);
const usdVenues = new Set(VENUES.filter(v => v.quote === 'USD').map(v => v.id));

function combine(side: Side, totals: Map<VenueId, Totals>, venue: VenueId, next: Totals) {
  const old = totals.get(venue);
  if (!old) { totals.set(venue, { ...next }); return; }
  old.usd += next.usd;
  old.count += next.count;
  old.extreme = side === 'buy' ? Math.max(old.extreme, next.extreme) : Math.min(old.extreme, next.extreme);
}

/** Aggregates all prints into sparse exchange-millisecond buckets. Finalized time only moves forward. */
export class SweepDetector {
  private buckets = { buy: new Map<number, Map<VenueId, Totals>>(), sell: new Map<number, Map<VenueId, Totals>>() };
  private finalized = { buy: -Infinity, sell: -Infinity };
  private newest = -Infinity;
  private lastTrim = -Infinity;

  constructor(private coin: Coin) {}

  add(trade: Trade): null {
    const { side, venue, px, usd } = trade, t = Math.trunc(trade.t);
    if (t <= this.finalized[side] || t < this.newest - MAX_AGE_MS - FUTURE_FRAME_MS) return null;
    this.newest = Math.max(this.newest, t);
    if (this.newest - this.lastTrim >= 1000) {
      const oldest = this.newest - MAX_AGE_MS - FUTURE_FRAME_MS;
      for (const buckets of Object.values(this.buckets)) {
        for (const at of buckets.keys()) if (at < oldest) buckets.delete(at);
      }
      this.lastTrim = this.newest;
    }
    const byTime = this.buckets[side];
    let at = byTime.get(t);
    if (!at) byTime.set(t, at = new Map());
    combine(side, at, venue, { first: px, extreme: px, usd, count: 1 });
    return null;
  }

  flush(now: number): Sweep[] {
    const out: Sweep[] = [];
    const due = Math.ceil(now - SWEEP_WINDOW_MS - SWEEP_GRACE_MS) - 1;
    for (const side of ['buy', 'sell'] as const) {
      const byTime = this.buckets[side];
      const times = [...byTime.keys()].sort((a, b) => a - b);
      let i = 0;
      while (i < times.length && times[i]! < now - MAX_AGE_MS) byTime.delete(times[i++]!);
      while (i < times.length && times[i]! <= due) {
        const start = times[i]!, end = start + SWEEP_WINDOW_MS;
        const volumes = new Map<VenueId, Totals>();
        while (i < times.length && times[i]! <= end) {
          const t = times[i++]!;
          for (const [venue, totals] of byTime.get(t)!) combine(side, volumes, venue, totals);
          byTime.delete(t);
        }
        this.finalized[side] = Math.max(this.finalized[side], end);
        const sweep = this.judge(start, side, volumes);
        if (sweep) out.push(sweep);
      }
      this.finalized[side] = Math.max(this.finalized[side], due);
    }
    return out.sort((a, b) => a.t - b.t);
  }

  private judge(t: number, side: Side, totals: Map<VenueId, Totals>): Sweep | null {
    const venues = venueOrder.filter(v => totals.has(v));
    let usd = 0, prints = 0;
    for (const { usd: volume, count } of totals.values()) { usd += volume; prints += count; }
    const { multi, single } = SWEEP_USD[this.coin === 'BTC' || this.coin === 'ETH' ? this.coin : 'other'];
    if (prints < 2 || (usd < single && (venues.length < 2 || usd < multi))) return null;
    const usdOnly = venues.every(id => usdVenues.has(id));
    let best: Totals | undefined, move = -1;
    for (const id of venues) {
      if (!usdOnly && usdVenues.has(id)) continue;
      const group = totals.get(id)!;
      const walk = Math.abs(group.extreme - group.first);
      if (walk > move) { best = group; move = walk; }
    }
    // Size alone is a print or burst. Require a directional price walk on one
    // book, so quote differences between venues cannot manufacture a sweep.
    if (!best || move <= 0) return null;
    return { t, side, usd, venues, pxFrom: best.first, pxTo: best.extreme, prints, ...(usdOnly && { usdOnly: true }) };
  }
}
