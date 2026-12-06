import type { Coin, Trade, VenueId } from '../types';
import { VENUES } from '../config';

export interface Sweep { t: number; side: 'buy' | 'sell'; usd: number; venues: VenueId[]; pxFrom: number; pxTo: number; prints: number }

export const SWEEP_WINDOW_MS = 100;
/** Same-side prints in one window: ≥ `multi` across 2+ venues, or ≥ `single` on any mix. */
export const SWEEP_USD = { BTC: { multi: 250_000, single: 1_000_000 }, ETH: { multi: 100_000, single: 400_000 } };

interface Window { start: number; usd: number; venues: Set<VenueId>; prints: number; pxFrom: number; pxTo: number }

/** One open window per side, so memory is constant. Each window is emitted at most once, by `add` or `flush`. */
export class SweepDetector {
  private open: Partial<Record<'buy' | 'sell', Window>> = {};
  constructor(private coin: Coin) {}

  add(trade: Trade): Sweep | null {
    const w = this.open[trade.side];
    if (w && trade.t <= w.start + SWEEP_WINDOW_MS) {
      w.usd += trade.usd;
      w.venues.add(trade.venue);
      w.prints++;
      w.pxTo = trade.side === 'buy' ? Math.max(w.pxTo, trade.px) : Math.min(w.pxTo, trade.px);
      return null;
    }
    this.open[trade.side] = { start: trade.t, usd: trade.usd, venues: new Set([trade.venue]), prints: 1, pxFrom: trade.px, pxTo: trade.px };
    return w ? this.close(trade.side, w) : null;
  }

  flush(now: number): Sweep[] {
    const out: Sweep[] = [];
    for (const side of ['buy', 'sell'] as const) {
      const w = this.open[side];
      if (w && now > w.start + SWEEP_WINDOW_MS) {
        delete this.open[side];
        const sweep = this.close(side, w);
        if (sweep) out.push(sweep);
      }
    }
    return out;
  }

  private close(side: 'buy' | 'sell', w: Window): Sweep | null {
    const { multi, single } = SWEEP_USD[this.coin];
    if (!(w.venues.size >= 2 && w.usd >= multi || w.usd >= single)) return null;
    return { t: w.start, side, usd: w.usd, venues: VENUES.map(v => v.id).filter(id => w.venues.has(id)), pxFrom: w.pxFrom, pxTo: w.pxTo, prints: w.prints };
  }
}
