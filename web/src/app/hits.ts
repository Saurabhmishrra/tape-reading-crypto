import { VENUES } from '../config';
import { binFor } from '../book/grid';
import type { Coin, Trade } from '../types';
import type { GradedLevel } from '../ui/map/renderer';
import type { Sweep } from '../worker/protocol';

/** `side` is the taker side; `px` is where it traded (a sweep's far end). */
export interface Hit {
  t: number; levelId: string; px: number; side: 'buy' | 'sell'; usd: number; sweep: boolean;
  /** A copy of the level as graded at detection, so the tape note reads the same after the level leaves the map. */
  level: GradedLevel;
}

export const HIT_DEBOUNCE_MS = 20_000;
export const HIT_PRINT_USD = { BTC: 100_000, ETH: 50_000 } satisfies Record<Coin, number>;
const USD_QUOTED = new Set(VENUES.filter(v => v.quote === 'USD').map(v => v.id));

const isSweep = (e: Trade | Sweep): e is Sweep => 'pxFrom' in e;

/**
 * Prints and sweeps that trade at a graded level. A print needs the size threshold and a USDT/USDC venue (USD venues
 * sit a few dollars off the USDT books); a sweep counts when its price range, widened by the tolerance, reaches the
 * level price or overlaps [lo, hi]. One hit per level, and a level is quiet for 20 s after a hit (`recent` plus the
 * hits made in this call).
 */
export function detectHits(events: (Trade | Sweep)[], levels: GradedLevel[], coin: Coin, recent: Hit[]): Hit[] {
  const bin = binFor(coin);
  const last = new Map<string, number[]>();
  for (const h of recent) (last.get(h.levelId) ?? last.set(h.levelId, []).get(h.levelId)!).push(h.t);
  const out: Hit[] = [];
  for (const e of events) {
    let lo: number, hi: number, px: number, usd: number, sweep: boolean;
    if (isSweep(e)) {
      if (e.usdOnly) continue; // R38: a USD-venue range sits off the USDT books
      lo = Math.min(e.pxFrom, e.pxTo); hi = Math.max(e.pxFrom, e.pxTo); px = e.pxTo; usd = e.usd; sweep = true;
    } else {
      if (USD_QUOTED.has(e.venue) || e.usd < HIT_PRINT_USD[coin]) continue;
      lo = hi = px = e.px; usd = e.usd; sweep = false;
    }
    for (const level of levels) {
      if (level.coin !== coin) continue;
      const tol = Math.max(bin / 2, level.price * 1e-4);
      const near = level.price >= lo - tol && level.price <= hi + tol;
      const inside = !sweep ? px >= level.lo && px <= level.hi : lo <= level.hi && hi >= level.lo;
      if (!near && !inside) continue;
      const times = last.get(level.id);
      if (times?.some(t => Math.abs(e.t - t) < HIT_DEBOUNCE_MS)) continue;
      (times ?? last.set(level.id, []).get(level.id)!).push(e.t);
      out.push({ t: e.t, levelId: level.id, px, side: e.side, usd, sweep, level: { ...level, grade: { ...level.grade } } });
    }
  }
  return out;
}
