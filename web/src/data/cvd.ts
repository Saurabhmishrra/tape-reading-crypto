/**
 * Cumulative volume delta for perp and spot venues, from the worker's 250 ms lanes. Flow is kept per 5 s bucket for
 * the last 8 h; the line is the running sum from the first kept bucket. A stretch with no lanes for more than 15 s
 * is a break (the level carries over, the line does not join across it).
 */
import { VENUES } from '../config';

const maskFor = (kind: 'perp' | 'spot') => VENUES.reduce((mask, venue, i) => venue.kind === kind ? mask | (1 << i) : mask, 0);
const PERPS = maskFor('perp'), SPOTS = maskFor('spot');
type Coverage = number | null; // bit i = venue i reported trade volume in this bucket; null = legacy archive
export function validCoverage(value: unknown, length: number): value is Coverage[] {
  return Array.isArray(value) && value.length === length && value.every(m =>
    m === null || (Number.isInteger(m) && m >= 0 && m < 2 ** VENUES.length));
}

export type CvdPoint = { t: number; v: number } | null;
export const GAP_MS = 15_000;

interface Saved { bucketMs: number; keepMs: number; keys: number[]; perp: number[]; spot: number[]; coverage: Coverage[]; breaks: number[]; end: number | null }

export class CvdSeries {
  private keys: number[] = [];
  private perp: number[] = [];
  private spot: number[] = [];
  private coverage: Coverage[] = [];
  private breaks = new Set<number>(); // bucket keys that start a new segment
  private end: number | null = null; // end of the newest lanes coverage
  private breakAtNext = false; // the next lanes chunk starts a new segment whatever the gap

  constructor(readonly bucketMs = 5000, private keepMs = 8 * 3_600_000) {}

  addLanes(m: { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array }, kinds: readonly ('perp' | 'spot')[]): void {
    const k = kinds.length;
    if (m.n <= 0 || k === 0) return;
    if (this.end !== null && (this.breakAtNext || m.t0 - this.end > GAP_MS)) this.breaks.add(this.keyOf(m.t0));
    this.breakAtNext = false;
    for (let i = 0; i < m.n; i++) {
      let p = 0, s = 0, observed = 0;
      for (let v = 0; v < k; v++) {
        const buy = m.buy[i * k + v] ?? 0, sell = m.sell[i * k + v] ?? 0;
        if (buy > 0 || sell > 0) observed |= 1 << v;
        const net = buy - sell;
        if (kinds[v] === 'perp') p += net; else s += net;
      }
      const key = this.keyOf(m.t0 + i * m.dt);
      let at = this.keys.length - 1;
      if (at >= 0 && key < this.keys[at]!) continue; // late: the newest bucket is already past it
      if (at < 0 || key > this.keys[at]!) { this.keys.push(key); this.perp.push(0); this.spot.push(0); this.coverage.push(0); at++; }
      if (this.coverage[at] !== null) this.coverage[at] = this.coverage[at]! | observed;
      this.perp[at]! += p;
      this.spot[at]! += s;
    }
    this.end = Math.max(this.end ?? 0, m.t0 + m.n * m.dt);
    this.prune();
  }

  /** Cumulative lines for buckets in [t0, t1], plus one neighbour each side so the line reaches the edges. */
  lines(t0: number, t1: number, now = Date.now()): { perp: CvdPoint[]; spot: CvdPoint[] } {
    const perp: CvdPoint[] = [], spot: CvdPoint[] = [];
    const n = this.keys.length;
    let lo = 0;
    while (lo < n && this.keys[lo]! + this.bucketMs < t0) lo++;
    lo = Math.max(0, lo - 1);
    let hi = n - 1;
    while (hi >= 0 && this.keys[hi]! > t1) hi--;
    hi = Math.min(n - 1, hi + 1);
    let p = 0, s = 0;
    for (let i = 0; i <= hi; i++) {
      p += this.perp[i]!; s += this.spot[i]!;
      if (i < lo) continue;
      const key = this.keys[i]!;
      if (i > lo && this.breaks.has(key)) { perp.push(null); spot.push(null); }
      const coverage = this.coverage[i]!;
      // A partial newest bucket may not have seen a trade on a side yet: that is early, not a gap, so the side keeps
      // its last real value instead of ending in a null.
      const early = this.forming(i, now);
      if (coverage === null || (coverage & PERPS)) perp.push({ t: key + this.bucketMs, v: p }); else if (!early) perp.push(null);
      if (coverage === null || (coverage & SPOTS)) spot.push({ t: key + this.bucketMs, v: s }); else if (!early) spot.push(null);
    }
    return { perp, spot };
  }

  /**
   * The newest bucket while lanes have not yet covered all of it and are still arriving (the last chunk is within
   * GAP_MS of `now`). After an outage a partial bucket counts as a finished one, so the readout stops looking live.
   */
  private forming(i: number, now: number): boolean {
    return i === this.keys.length - 1 && this.end !== null && this.end < this.keys[i]! + this.bucketMs && now - this.end <= GAP_MS;
  }

  /** The next lanes chunk starts a new segment, however small the gap (a restart is never joined silently). */
  breakNext(): void { this.breakAtNext = true; }

  firstT(): number | null { return this.keys.length ? this.keys[0]! : null; }

  endT(): number | null { return this.end; }

  /** Bucket ending at the cursor, or for the live note the latest complete bucket (not a partial newest one). */
  coverageAt(t: number | null, now = Date.now()) {
    let i = t === null ? this.keys.length - 1 : this.keys.indexOf(this.keyOf(t - 1));
    if (t === null && i > 0 && this.forming(i, now) && !this.breaks.has(this.keys[i]!)) i--; // never across a break
    return i < 0 ? undefined : this.coverage[i];
  }

  toJSON(): Saved {
    const saved: Saved = {
      bucketMs: this.bucketMs, keepMs: this.keepMs, keys: this.keys, perp: this.perp, spot: this.spot,
      coverage: this.coverage, breaks: [...this.breaks], end: this.end,
    };
    return saved;
  }

  static fromJSON(x: unknown): CvdSeries {
    const o = (x && typeof x === 'object' ? x : {}) as Partial<Saved>;
    const { keys, perp, spot } = o;
    if (!Array.isArray(keys) || !Array.isArray(perp) || !Array.isArray(spot)
      || keys.length !== perp.length || keys.length !== spot.length || !keys.every(n => Number.isFinite(n))) return new CvdSeries();
    if (o.coverage !== undefined && !validCoverage(o.coverage, keys.length)) return new CvdSeries();
    const s = new CvdSeries(o.bucketMs, o.keepMs);
    s.keys = [...keys]; s.perp = [...perp]; s.spot = [...spot];
    s.coverage = o.coverage ? [...o.coverage] : keys.map(() => null);
    s.breaks = new Set(Array.isArray(o.breaks) ? o.breaks : []);
    s.end = typeof o.end === 'number' ? o.end : null;
    s.prune();
    return s;
  }

  /**
   * Server history up to the last complete 5 s bucket before its end, then this page's own buckets from there on.
   * The server's last, partial bucket is never used. A gap between the two becomes a break.
   */
  static stitch(server: CvdSeries, local: CvdSeries, now = Date.now()): CvdSeries {
    const out = new CvdSeries(local.bucketMs, local.keepMs);
    const sEnd = server.end;
    if (sEnd === null || server.bucketMs !== local.bucketMs) {
      out.keys = [...local.keys]; out.perp = [...local.perp]; out.spot = [...local.spot];
      out.coverage = [...local.coverage]; out.breaks = new Set(local.breaks); out.end = local.end;
      return out;
    }
    const X = Math.min(Math.floor(sEnd / server.bucketMs), Math.floor(now / server.bucketMs)) * server.bucketMs; // never past now
    for (let i = 0; i < server.keys.length && server.keys[i]! < X; i++) {
      out.keys.push(server.keys[i]!); out.perp.push(server.perp[i]!); out.spot.push(server.spot[i]!); out.coverage.push(server.coverage[i]!);
    }
    for (const b of server.breaks) if (b < X) out.breaks.add(b);
    let firstLocal = -1;
    for (let i = 0; i < local.keys.length; i++) {
      if (local.keys[i]! < X) continue;
      if (firstLocal < 0) firstLocal = i;
      out.keys.push(local.keys[i]!); out.perp.push(local.perp[i]!); out.spot.push(local.spot[i]!); out.coverage.push(local.coverage[i]!);
    }
    // The server covers up to X, so a break the local series put at its first key at or after X is not a real hole.
    const firstKey = firstLocal >= 0 ? local.keys[firstLocal]! : null;
    for (const b of local.breaks) if (b >= X && b !== firstKey) out.breaks.add(b);
    if (firstLocal >= 0 && local.keys[firstLocal]! - X > GAP_MS) out.breaks.add(local.keys[firstLocal]!);
    out.end = firstLocal >= 0 ? Math.max(local.end ?? 0, X) : X;
    out.prune();
    return out;
  }

  private keyOf(t: number) { return Math.floor(t / this.bucketMs) * this.bucketMs; }

  private prune(): void {
    if (this.end === null) return;
    const cutoff = this.end - this.keepMs;
    let n = 0;
    while (n < this.keys.length && this.keys[n]! < cutoff) n++;
    if (!n) return;
    for (const key of this.keys.slice(0, n)) this.breaks.delete(key);
    this.keys.splice(0, n); this.perp.splice(0, n); this.spot.splice(0, n); this.coverage.splice(0, n);
    if (this.keys.length) this.breaks.delete(this.keys[0]!); // the first kept bucket starts the line anyway
  }
}
