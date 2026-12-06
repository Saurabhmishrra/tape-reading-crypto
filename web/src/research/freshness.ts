import type { BookMsg } from '../feeds/types';
import type { Trade, VenueId } from '../types';

export const BOOK_MAX_AGE = 15_000;
export const SUPPLEMENT_MAX_AGE = 90_000;
const TRADE_MAX_AGE = 10_000;
const CLOCK_SKEW = 2_000;

export interface BookClock {
  received: number;
  exchange: number | null;
}

export function recent(exchange: number, received: number, age: number) {
  return Number.isFinite(exchange) && exchange > 0 && exchange <= received + CLOCK_SKEW && received - exchange <= age;
}

export function bookClock(book: BookMsg, received: number, age = BOOK_MAX_AGE): BookClock | null {
  if (book.timestamp === 'receipt') return { received, exchange: null };
  return recent(book.t, received, age) ? { received, exchange: book.t } : null;
}

export function bookIsLive(clock: BookClock | undefined, now: number) {
  return clock !== undefined && recent(clock.received, now, BOOK_MAX_AGE)
    && (clock.exchange === null || recent(clock.exchange, now, BOOK_MAX_AGE));
}

export class TradeGate {
  private ids = new Map<VenueId, Map<string, number>>();
  private latest = new Map<VenueId, number>();
  private sequence = new Map<VenueId, number>();

  inspect(trade: Trade, now: number): { drop?: 'late' | 'duplicate'; jump?: [number, number] } {
    const { venue, id, t } = trade;
    if (!recent(t, now, TRADE_MAX_AGE)) return { drop: 'late' };
    const previous = this.latest.get(venue);
    if (previous !== undefined && t < previous - CLOCK_SKEW) return { drop: 'late' };
    this.latest.set(venue, Math.max(previous ?? 0, t));
    if (id === undefined) return {};
    const ids = this.ids.get(venue) ?? new Map<string, number>();
    this.ids.set(venue, ids);
    if (ids.has(id)) return { drop: 'duplicate' };
    ids.set(id, now);
    for (const [key, time] of ids) {
      if (now - time <= 2 * TRADE_MAX_AGE && ids.size <= 150_000) break;
      ids.delete(key);
    }
    if (venue !== 'binance_spot' && venue !== 'binance_perp' && venue !== 'coinbase_spot') return {};
    const seq = Number(id);
    if (!Number.isSafeInteger(seq)) return {};
    const last = this.sequence.get(venue) ?? seq;
    this.sequence.set(venue, Math.max(last, seq));
    return seq > last + 1 ? { jump: [last + 1, seq - 1] } : {};
  }
}
