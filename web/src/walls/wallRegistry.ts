// Adapted from tape_reader/wallreg.py
import type { Coin, Trade, VenueId } from '../types';
import type { BookSide, VenueBook } from '../book/venueBook';
import { binFor } from '../book/grid';

export interface Wall {
  id: string;
  venue: VenueId;
  side: BookSide;
  lo: number;
  hi: number;
  usd: number;
  firstSeen: number;
  peakUsd: number;
}
export interface WallEvent { wallId: string; kind: 'pulled' | 'filled'; t: number }
interface Tracked extends Wall { qualifyingAt: number; peakAt: number; traded: number; resolved: boolean }

const WINDOW = 120_000;
const wallSize = (coin: Coin) => coin === 'BTC' ? 25 : coin === 'ETH' ? 2 : 3 * binFor(coin);
const minimum = (coin: Coin) => coin === 'BTC' ? 15e6 : coin === 'ETH' ? 10e6 : 250_000;

export class WallRegistry {
  private tracked = new Map<string, Tracked>();
  private pending: WallEvent[] = [];

  constructor(private coin: Coin) {}

  private key(venue: VenueId, side: BookSide, bin: number) {
    return `${venue}:${this.coin}:${side}:${bin}`;
  }

  sample(venue: VenueId, book: VenueBook, now: number) {
    if (venue === 'hyperliquid_perp') return;
    const mid = book.mid();
    if (!book.ready || mid === null) {
      this.clear(venue);
      return;
    }
    const size = wallSize(this.coin), floor = minimum(this.coin);
    const buckets = new Map<string, { usd: number; bin: number; side: BookSide }>();
    for (const side of ['bid', 'ask'] as const) {
      const levels = book.levels(side);
      const edge = book.coverage()[side];
      if (edge === null) continue;
      for (const [px, units] of levels) {
        if (Math.abs(px - mid) > mid * .02) continue;
        const bin = Math.floor(px / size);
        if (side === 'bid' ? bin * size < edge : (bin + 1) * size > edge) continue;
        const id = this.key(venue, side, bin);
        const value = buckets.get(id) ?? { usd: 0, bin, side };
        value.usd += px * units;
        buckets.set(id, value);
      }
    }
    const depths = [...buckets.values()].map(v => v.usd).sort((a, b) => a - b);
    const median = depths.length ? (depths[(depths.length - 1) >> 1]! + depths[depths.length >> 1]!) / 2 : 0;
    const threshold = Math.max(floor, 3 * median);
    for (const wall of this.tracked.values()) {
      if (wall.venue !== venue) continue;
      const { lo, hi, side } = wall;
      const edge = book.coverage()[side];
      if (edge === null || (side === 'bid' ? lo < edge || hi > mid : hi > edge || lo < mid)) {
        this.tracked.delete(wall.id);
        continue;
      }
      const depth = buckets.get(wall.id)?.usd ?? 0;
      if (!wall.resolved && now - wall.peakAt <= WINDOW && wall.peakUsd >= floor && depth <= wall.peakUsd / 2) {
        const kind = wall.traded / (wall.peakUsd - depth) < .2 ? 'pulled' : 'filled';
        this.pending.push({ wallId: wall.id, kind, t: now });
        wall.resolved = true;
      }
      wall.usd = depth;
      if (now - wall.qualifyingAt >= WINDOW) this.tracked.delete(wall.id);
    }
    for (const [id, { usd, bin, side }] of buckets) {
      if (usd < threshold) continue;
      let wall = this.tracked.get(id);
      if (!wall) {
        wall = { id, venue, side, lo: bin * size, hi: (bin + 1) * size, usd, firstSeen: now,
          peakUsd: usd, peakAt: now, qualifyingAt: now, traded: 0, resolved: false };
        this.tracked.set(id, wall);
      }
      wall.qualifyingAt = now;
      if (now - wall.peakAt > WINDOW || usd > wall.peakUsd) {
        wall.peakAt = now;
        wall.peakUsd = usd;
        wall.traded = 0;
        wall.resolved = false;
      }
    }
  }

  clear(venue: VenueId) {
    for (const [id, wall] of this.tracked) {
      if (wall.venue === venue) this.tracked.delete(id);
    }
  }

  walls(): Wall[] {
    return [...this.tracked.values()].filter(wall => !wall.resolved && wall.usd >= minimum(this.coin));
  }

  onTrade(t: Trade) {
    if (t.coin !== this.coin) return;
    const id = this.key(t.venue, t.side === 'sell' ? 'bid' : 'ask', Math.floor(t.px / wallSize(this.coin)));
    const w = this.tracked.get(id);
    if (w && t.t >= w.peakAt) w.traded += t.usd;
  }

  events() {
    return this.pending.splice(0);
  }
}
