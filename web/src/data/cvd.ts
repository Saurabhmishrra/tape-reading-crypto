/**
 * Cumulative volume delta for perp and spot venues, from the worker's 250 ms lanes. Flow is kept per 5 s bucket for
 * the last 8 h; the line is the running sum from the first kept bucket. A stretch with no lanes for more than 15 s
 * is a break (the level carries over, the line does not join across it).
 */
export type CvdPoint = { t: number; v: number } | null;
export const GAP_MS = 15_000;

interface Saved { bucketMs: number; keepMs: number; keys: number[]; perp: number[]; spot: number[]; breaks: number[]; end: number | null }

export class CvdSeries {
  private keys: number[] = [];
  private perp: number[] = [];
  private spot: number[] = [];
  private breaks = new Set<number>(); // bucket keys that start a new segment
  private end: number | null = null; // end of the newest lanes coverage

  constructor(readonly bucketMs = 5000, private keepMs = 8 * 3_600_000) {}

  addLanes(m: { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array }, kinds: readonly ('perp' | 'spot')[]): void {
    const k = kinds.length;
    if (m.n <= 0 || k === 0) return;
    if (this.end !== null && m.t0 - this.end > GAP_MS) this.breaks.add(this.keyOf(m.t0));
    for (let i = 0; i < m.n; i++) {
      let p = 0, s = 0;
      for (let v = 0; v < k; v++) {
        const net = (m.buy[i * k + v] ?? 0) - (m.sell[i * k + v] ?? 0);
        if (kinds[v] === 'perp') p += net; else s += net;
      }
      const key = this.keyOf(m.t0 + i * m.dt);
      let at = this.keys.length - 1;
      if (at >= 0 && key < this.keys[at]!) continue; // late: the newest bucket is already past it
      if (at < 0 || key > this.keys[at]!) { this.keys.push(key); this.perp.push(0); this.spot.push(0); at++; }
      this.perp[at]! += p;
      this.spot[at]! += s;
    }
    this.end = Math.max(this.end ?? 0, m.t0 + m.n * m.dt);
    this.prune();
  }

  /** Cumulative lines for buckets in [t0, t1], plus one neighbour each side so the line reaches the edges. */
  lines(t0: number, t1: number): { perp: CvdPoint[]; spot: CvdPoint[] } {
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
      perp.push({ t: key + this.bucketMs, v: p });
      spot.push({ t: key + this.bucketMs, v: s });
    }
    return { perp, spot };
  }

  firstT(): number | null { return this.keys.length ? this.keys[0]! : null; }

  endT(): number | null { return this.end; }

  toJSON(): unknown {
    const saved: Saved = {
      bucketMs: this.bucketMs, keepMs: this.keepMs, keys: this.keys, perp: this.perp, spot: this.spot,
      breaks: [...this.breaks], end: this.end,
    };
    return saved;
  }

  static fromJSON(x: unknown): CvdSeries {
    const o = (x && typeof x === 'object' ? x : {}) as Partial<Saved>;
    const { keys, perp, spot } = o;
    if (!Array.isArray(keys) || !Array.isArray(perp) || !Array.isArray(spot)
      || keys.length !== perp.length || keys.length !== spot.length || !keys.every(n => Number.isFinite(n))) return new CvdSeries();
    const s = new CvdSeries(o.bucketMs, o.keepMs);
    s.keys = [...keys]; s.perp = [...perp]; s.spot = [...spot];
    s.breaks = new Set(Array.isArray(o.breaks) ? o.breaks : []);
    s.end = typeof o.end === 'number' ? o.end : null;
    s.prune();
    return s;
  }

  private keyOf(t: number) { return Math.floor(t / this.bucketMs) * this.bucketMs; }

  private prune(): void {
    if (this.end === null) return;
    const cutoff = this.end - this.keepMs;
    let n = 0;
    while (n < this.keys.length && this.keys[n]! < cutoff) n++;
    if (!n) return;
    for (const key of this.keys.slice(0, n)) this.breaks.delete(key);
    this.keys.splice(0, n); this.perp.splice(0, n); this.spot.splice(0, n);
    if (this.keys.length) this.breaks.delete(this.keys[0]!); // the first kept bucket starts the line anyway
  }
}
