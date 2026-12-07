import type { Coin, Trade, VenueId } from '../types';
import { VENUES } from '../config';

export interface Sweep { t: number; side: 'buy' | 'sell'; usd: number; venues: VenueId[]; pxFrom: number; pxTo: number; prints: number;
  /** Only USD-quoted venues printed: the range is not usable for hits (R38). */
  usdOnly?: boolean }

export const SWEEP_WINDOW_MS = 100;
/** Lateness allowance on the local clock: venues deliver prints 100-300 ms apart. */
export const SWEEP_GRACE_MS = 500;
const MAX_AGE_MS = 5000, MAX_PRINTS = 2000;
/** Same-side prints in one window: ≥ `multi` across 2+ venues, or ≥ `single` on any mix. */
export const SWEEP_USD = { BTC: { multi: 250_000, single: 1_000_000 }, ETH: { multi: 100_000, single: 400_000 } };

type Side = 'buy' | 'sell';

/**
 * Prints are buffered per side and clustered by exchange timestamp (a cluster starts at its earliest print and takes
 * prints with start <= t <= start + 100). A cluster is only judged once start + 100 + 500 ms has passed on the local
 * clock, so a slow venue's earlier-stamped print can still join it. Each cluster is emitted at most once, by `flush`.
 * The buffer holds at most 5 s and 2,000 prints per side.
 */
export class SweepDetector {
  private buf: Record<Side, Trade[]> = { buy: [], sell: [] };
  constructor(private coin: Coin) {}

  add(trade: Trade): Sweep | null {
    const b = this.buf[trade.side];
    b.push(trade);
    if (b.length > MAX_PRINTS) b.splice(0, b.length - MAX_PRINTS);
    return null;
  }

  flush(now: number): Sweep[] {
    const out: Sweep[] = [];
    for (const side of ['buy', 'sell'] as const) {
      const sorted = this.buf[side].filter(t => t.t >= now - MAX_AGE_MS).sort((a, b) => a.t - b.t);
      let i = 0;
      while (i < sorted.length) {
        const start = sorted[i]!.t;
        if (!(start + SWEEP_WINDOW_MS + SWEEP_GRACE_MS < now)) break;
        let j = i;
        while (j < sorted.length && sorted[j]!.t <= start + SWEEP_WINDOW_MS) j++;
        const sweep = this.judge(side, sorted.slice(i, j));
        if (sweep) out.push(sweep);
        i = j;
      }
      this.buf[side] = sorted.slice(i);
    }
    return out.sort((a, b) => a.t - b.t);
  }

  private judge(side: Side, prints: Trade[]): Sweep | null {
    const usd = prints.reduce((s, p) => s + p.usd, 0), venues = new Set(prints.map(p => p.venue));
    const { multi, single } = SWEEP_USD[this.coin];
    if (!(venues.size >= 2 && usd >= multi || usd >= single)) return null;
    // The move is read on one venue: venues quote a few dollars apart, and that offset is not movement.
    // Each venue walks from its first print to its extreme in the sweep direction. R38: the largest walk among
    // non-USD venues wins (ties go to lane order); a sweep printed only on USD venues keeps its own range, flagged.
    const usdVenues = new Set(VENUES.filter(v => v.quote === 'USD').map(v => v.id));
    const usdOnly = [...venues].every(id => usdVenues.has(id));
    const rank = new Map(VENUES.map((v, i) => [v.id, i]));
    let best: { rank: number; from: number; to: number } | null = null, bestMove = -1;
    for (const id of venues) {
      if (!usdOnly && usdVenues.has(id)) continue;
      const own = prints.filter(p => p.venue === id);
      const from = own[0]!.px;
      const to = side === 'buy' ? Math.max(...own.map(p => p.px)) : Math.min(...own.map(p => p.px));
      const move = Math.abs(to - from), r = rank.get(id) ?? 2 * VENUES.length;
      if (move > bestMove || (move === bestMove && r < best!.rank)) { best = { rank: r, from, to }; bestMove = move; }
    }
    return { t: prints[0]!.t, side, usd, venues: VENUES.map(v => v.id).filter(id => venues.has(id)),
      pxFrom: best!.from, pxTo: best!.to, prints: prints.length, ...(usdOnly && { usdOnly: true }) };
  }
}
