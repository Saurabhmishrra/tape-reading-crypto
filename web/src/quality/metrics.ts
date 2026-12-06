import type { Trade, VenueId } from '../types';
import type { BookSide, VenueBook } from '../book/venueBook';
import type { Order } from '../feeds/types';

export interface VenueQuality {
  venue: VenueId;
  spreadBps: number | null;
  depth: { b10: number; b50: number; b100: number; a10: number; a50: number; a100: number };
  partial: Record<keyof VenueQuality['depth'], boolean>;
  cost1mBuyBps: number | null;
  cost1mSellBps: number | null;
  volShare1h: number;
}

export function impact(levels: Order[], mid: number, direction: 1 | -1, budget = 1_000_000) {
  let remaining = budget, coins = 0;
  for (const [price, size] of levels) {
    const spend = Math.min(remaining, price * size);
    coins += spend / price;
    remaining -= spend;
    if (remaining < 1e-6) return Math.max(0, direction * (budget / coins - mid) / mid * 10_000);
  }
  return null;
}

export function fromVolume(book: VenueBook, venueVolume: number, allVolume: number): VenueQuality {
  const bid = book.bestBid(), ask = book.bestAsk(), mid = book.mid();
  const reach = book.reach();
  const depth = { b10: 0, b50: 0, b100: 0, a10: 0, a50: 0, a100: 0 };
  const partial = { b10: true, b50: true, b100: true, a10: true, a50: true, a100: true };
  if (mid !== null) {
    for (const [side, prefix] of [['bid', 'b'], ['ask', 'a']] as [BookSide, 'b' | 'a'][]) {
      const levels = book.levels(side);
      for (const band of [10, 50, 100] as const) {
        const key = `${prefix}${band}` as const;
        partial[key] = reach[side] + 1e-9 < band;
        const bandUsd = levels.reduce((sum, [price, size]) =>
          Math.abs(price - mid) / mid * 10_000 <= band ? sum + price * size : sum, 0);
        depth[key] = bandUsd;
      }
    }
  }
  return { venue: book.venue, spreadBps: mid && bid && ask ? (ask - bid) / mid * 10_000 : null, depth, partial,
    cost1mBuyBps: mid ? impact(book.levels('ask'), mid, 1) : null,
    cost1mSellBps: mid ? impact(book.levels('bid'), mid, -1) : null,
    volShare1h: allVolume ? venueVolume / allVolume : 0 };
}

export function quality(book: VenueBook, trades1h: Trade[], allTrades1hUsd: number) {
  return fromVolume(book, trades1h.reduce((sum, t) => sum + t.usd, 0), allTrades1hUsd);
}

export class HourlyVolume {
  private slots = new Map<number, Map<VenueId, number>>();

  add(trade: Trade) {
    const minute = Math.floor(trade.t / 60_000);
    const values = this.slots.get(minute) ?? new Map<VenueId, number>();
    values.set(trade.venue, (values.get(trade.venue) ?? 0) + trade.usd);
    this.slots.set(minute, values);
  }

  totals(now: number) {
    const minute = Math.floor(now / 60_000);
    const total = new Map<VenueId, number>();
    for (const [m, values] of this.slots) {
      if (m <= minute - 60) {
        this.slots.delete(m);
      } else if (m <= minute) {
        for (const [venue, usd] of values) total.set(venue, (total.get(venue) ?? 0) + usd);
      }
    }
    return total;
  }
}
