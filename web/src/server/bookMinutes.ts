import { BOOK_MINUTE_STEP, BOOK_MINUTES_MS, decodeBookMinutes, type BookMinute } from '../data/sharedDepth';
import type { GridColumn } from '../types';

export { BOOK_MINUTES_MS };
export const MIN_MINUTE_SAMPLES = 10;
export const MAX_MINUTE_CELLS = 4096;

type Row = { t: number; json: string };
type Open = { t: number; bin: number; lo: number; hi: number; bids: Float64Array; asks: Float64Array; n: number; venues: number; mid: number };

/** Three significant figures, whole USD: a faint 1 s flash and a full-minute wall stay distinguishable, the payload stays small. */
export function round3(v: number): number {
  return v > 0 ? Math.round(Number(v.toPrecision(3))) : 0;
}

/**
 * Time-averages the 1 s columns of each minute over ABSOLUTE price bins (columns in one minute may have different p0),
 * keeps 24 h of closed minutes as ready-made JSON rows.
 */
export class BookMinutes {
  constructor(private readonly persist?: (row: Row, bin: number) => void) {}
  private rows: Row[] = [];
  private open: Open | null = null;

  /** Feed one captured 1 s column. A column from a later minute closes the one before it. */
  add(col: GridColumn): void {
    const t = Math.floor(col.t / BOOK_MINUTE_STEP) * BOOK_MINUTE_STEP;
    if (this.open && t < this.open.t) return; // late column from a minute that already closed
    if (this.open && t > this.open.t) this.close(col.t);
    if (t <= (this.rows.at(-1)?.t ?? -1)) return; // a minute we already hold (restored after a restart)
    const lo = Math.round(col.p0 / col.bin);
    const n = col.bids.length;
    if (!n || col.asks.length !== n) return;
    let o = this.open;
    if (!o) o = this.open = { t, bin: col.bin, lo, hi: lo + n, bids: new Float64Array(n), asks: new Float64Array(n), n: 0, venues: 0, mid: 0 };
    if (col.bin !== o.bin) return;
    if (lo < o.lo || lo + n > o.hi) this.grow(o, Math.min(lo, o.lo), Math.max(lo + n, o.hi));
    for (let i = 0; i < n; i++) {
      o.bids[lo - o.lo + i]! += col.bids[i]!;
      o.asks[lo - o.lo + i]! += col.asks[i]!;
    }
    o.n++;
    o.venues = Math.max(o.venues, col.archivedVenues ?? 0);
    o.mid = lo + n / 2; // centre of the newest column: where a clipped minute stays
  }

  private grow(o: Open, lo: number, hi: number) {
    const bids = new Float64Array(hi - lo), asks = new Float64Array(hi - lo);
    bids.set(o.bids, o.lo - lo);
    asks.set(o.asks, o.lo - lo);
    Object.assign(o, { lo, hi, bids, asks });
  }

  private close(now: number) {
    const o = this.open;
    this.open = null;
    if (!o || o.n < MIN_MINUTE_SAMPLES) return;
    let lo = o.lo, hi = o.hi;
    if (hi - lo > MAX_MINUTE_CELLS) {
      lo = Math.max(o.lo, Math.min(Math.round(o.mid - MAX_MINUTE_CELLS / 2), o.hi - MAX_MINUTE_CELLS));
      hi = lo + MAX_MINUTE_CELLS;
    }
    const bids: number[] = [], asks: number[] = [];
    for (let i = lo; i < hi; i++) { bids.push(round3(o.bids[i - o.lo]! / o.n)); asks.push(round3(o.asks[i - o.lo]! / o.n)); }
    const row = { t: o.t, json: JSON.stringify([o.t, lo * o.bin, o.venues, bids, asks, o.n]) };
    if (this.persist) { this.persist(row, o.bin); return; }
    this.rows.push(row);
    this.trim(now);
  }

  private trim(now: number) {
    const first = this.rows.findIndex(row => row.t >= now - BOOK_MINUTES_MS);
    if (first < 0) this.rows.length = 0;
    else if (first > 0) this.rows.splice(0, first);
  }

  /** Re-adopt saved minutes (older than what is held already). */
  restore(minutes: BookMinute[]) {
    const held = new Map(this.rows.map(row => [row.t, row]));
    for (const m of minutes) {
      if (held.has(m.t)) continue;
      held.set(m.t, { t: m.t, json: JSON.stringify([m.t, m.p0, m.archivedVenues, Array.from(m.bids, Math.round), Array.from(m.asks, Math.round), m.n]) });
    }
    this.rows = [...held.values()].sort((a, b) => a.t - b.t);
  }

  checkpointRows(now: number): readonly Row[] {
    this.trim(now);
    return this.rows;
  }

  get count() { return this.rows.length; }
  get newest() { return this.rows.at(-1)?.t ?? null; }

  payload(coin: string, after = -1, until = Infinity, now = Date.now()): string {
    this.trim(now);
    return `{"version":1,"market":"${coin}","step":${BOOK_MINUTE_STEP},"columns":[${this.rows.filter(row => row.t > after && row.t <= until).map(row => row.json).join(',')}]}`;
  }
}

/** Saved file text to minutes. Null (with the reason) for a corrupt file; never throws. */
export function restoreBookMinutesText(text: string, coin: Parameters<typeof decodeBookMinutes>[1], now: number, why: (reason: string) => void = () => {}): BookMinute[] | null {
  try { return decodeBookMinutes(JSON.parse(text), coin, now); } catch (error) {
    why(error instanceof Error ? error.message : String(error));
    return null;
  }
}
