import type { VenueId } from '../types';

/** The reference venue drives candles, tape pace and wall episodes: the first live venue in this order. */
export const REFERENCE_ORDER: VenueId[] = ['binance_perp', 'okx_perp', 'bybit_perp', 'bitget_perp'];

export function pickReference(live: Set<VenueId>): VenueId | null {
  return REFERENCE_ORDER.find(venue => live.has(venue)) ?? null;
}

/** Lets a post through at most once a second. */
export class CandleThrottle {
  private last = -Infinity;
  due(now: number, everyMs = 1000) {
    if (now - this.last < everyMs) return false;
    this.last = now;
    return true;
  }
}
