import type { Candle, Trade } from '../types';

const SECOND = 1000, WINDOW_S = 300, HOUR = 3_600_000;
const MIN_ELAPSED_MIN = 1;

const hourOfWeek = (t: number) => { const d = new Date(t); return d.getUTCDay() * 24 + d.getUTCHours(); };

/**
 * Taker USD per minute on the reference venue over 5 minutes, against the usual rate for this hour of the week.
 * Holds per-second sums for 5 minutes only. Call `reset` when the reference changes.
 */
export class PaceMeter {
  private sums = new Map<number, number>();
  private usual: Candle[] = [];
  private since: number;
  constructor(private clock: () => number = Date.now) { this.since = clock(); }

  reset(now = this.clock()) { this.sums.clear(); this.since = now; }

  setUsual(klines1h: Candle[]) { this.usual = klines1h; }

  add(trade: Trade) {
    if (trade.t < this.since) return;
    const s = Math.floor(trade.t / SECOND);
    this.sums.set(s, (this.sums.get(s) ?? 0) + trade.usd);
    if (this.sums.size > WINDOW_S + 5) this.prune(this.clock());
  }

  /** Taker USD per minute, or null before a full minute has elapsed since start or reset. */
  livePerMin(now: number): number | null {
    const elapsedMin = (now - this.since) / 60_000;
    if (elapsedMin < MIN_ELAPSED_MIN) return null;
    this.prune(now);
    let usd = 0;
    for (const v of this.sums.values()) usd += v;
    return usd / Math.min(5, elapsedMin);
  }

  /** Median 1h quote volume across the same UTC hour of the week, per minute. The unfinished current hour is left out. */
  usualPerMin(now: number): number | null {
    const how = hourOfWeek(now), open = Math.floor(now / HOUR) * HOUR;
    const vs = this.usual.filter(c => c.t < open && hourOfWeek(c.t) === how && Number.isFinite(c.v)).map(c => c.v).sort((a, b) => a - b);
    if (!vs.length) return null;
    const m = vs.length >> 1;
    return (vs.length % 2 ? vs[m]! : (vs[m - 1]! + vs[m]!) / 2) / 60;
  }

  ratio(now: number): number | null {
    const live = this.livePerMin(now), usual = this.usualPerMin(now);
    return live === null || usual === null || usual <= 0 ? null : live / usual;
  }

  private prune(now: number) {
    const cutoff = Math.floor(now / SECOND) - WINDOW_S;
    for (const s of this.sums.keys()) if (s <= cutoff) this.sums.delete(s);
  }
}
