import { PALETTE } from './palette';

export type RGBA = [number, number, number, number];
const hex = (h: string): [number, number, number] => [
  parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16),
];
const BID_RAMP = PALETTE.bidRamp.map(hex);
const ASK_RAMP = PALETTE.askRamp.map(hex);
const STOPS = PALETTE.rampStops;

/** Reuse the log range for a whole column. Write directly into the tile, leaving alpha to the caller. */
export function heatWriter(lo: number, hi: number) {
  const base = Math.log(Math.max(lo, 1e-9));
  const span = Math.log(Math.max(hi, lo * 1.0001)) - base;
  return (d: Uint8ClampedArray | RGBA, offset: number, usd: number, bid: boolean) => {
    const t = Math.min(1, Math.max(0, (Math.log(usd) - base) / span));
    let i = 1;
    while (i < STOPS.length - 1 && t > STOPS[i]!) i++;
    const k = (t - STOPS[i - 1]!) / (STOPS[i]! - STOPS[i - 1]!);
    const ramp = bid ? BID_RAMP : ASK_RAMP;
    const a = ramp[i - 1]!, b = ramp[i]!;
    d[offset] = Math.round(a[0] + (b[0] - a[0]) * k);
    d[offset + 1] = Math.round(a[1] + (b[1] - a[1]) * k);
    d[offset + 2] = Math.round(a[2] + (b[2] - a[2]) * k);
  };
}

/** Log-scaled colour for a resting-order USD size. */
export function heatColor(usd: number, lo: number, hi: number, side: 'bid' | 'ask'): RGBA {
  if (!(usd > 0)) return [0, 0, 0, 0];
  const rgba: RGBA = [0, 0, 0, 255];
  heatWriter(lo, hi)(rgba, 0, usd, side === 'bid');
  return rgba;
}

/** The colour window used when nothing is visible yet. */
export const EMPTY_WINDOW: Readonly<{ lo: number; hi: number }> = { lo: 1e4, hi: 1e7 };

/** Select an exact rank in-place. Scan from both ends to avoid moving already partitioned values.
 * Bound the work on pathological pivots by falling back to a typed sort of the remaining interval. */
function select(a: Float32Array, rank: number, left: number, right: number): number {
  for (let step = 0; left < right; step++) {
    if (step >= 32 || right - left < 32) {
      a.subarray(left, right + 1).sort();
      break;
    }
    const pivot = a[(left + right) >>> 1]!;
    let i = left, j = right;
    while (i <= j) {
      while (a[i]! < pivot) i++;
      while (a[j]! > pivot) j--;
      if (i <= j) {
        const x = a[i]!;
        a[i++] = a[j]!;
        a[j--] = x;
      }
    }
    if (rank <= j) right = j;
    else if (rank >= i) left = i;
    else break;
  }
  return a[rank]!;
}

function windowOf(nz: Float32Array, count: number) {
  if (!count) return { ...EMPTY_WINDOW };
  const k = Math.floor(.35 * count);
  const lo = select(nz, k, 0, count - 1);
  const hi = select(nz, Math.floor(.995 * count), k, count - 1);
  return { lo, hi: Math.max(hi, lo * 1.5) };
}

/** The 35th and 99.5th percentiles of the non-zero cells: the colour window that keeps the map readable. */
export function autoWindow(values: Float32Array[]): { lo: number; hi: number } {
  let total = 0;
  for (const v of values) total += v.length;
  const stride = Math.max(1, Math.floor(total / 400_000));
  const nz = new Float32Array(Math.ceil(total / stride));
  let count = 0, offset = 0;
  for (const v of values) {
    let i = offset;
    for (; i < v.length; i += stride) if (v[i]! > 0) nz[count++] = v[i]!;
    offset = i - v.length;
  }
  return windowOf(nz, count);
}

type WindowCol = { p0: number; bin: number; bids: Float32Array; asks: Float32Array } | undefined;

/**
 * The colour window for what is on screen: 35th and 99.5th percentile of the non-zero cells in columns
 * `i0..i1` whose price (`p0 + (k + 1) * bin`) lies in `[pLo, pHi]`. Zoomed out, walls would otherwise vanish
 * into the whole day's quiet liquidity; this keeps them bright at any zoom.
 */
export function visibleWindow(cols: ReadonlyArray<WindowCol>, i0: number, i1: number, pLo: number, pHi: number): { lo: number; hi: number } {
  const a = Math.max(0, Math.ceil(i0));
  const b = Math.min(cols.length - 1, Math.floor(i1));
  const rows = (c: NonNullable<WindowCol>) => {
    const k0 = Math.max(0, Math.ceil((pLo - c.p0) / c.bin) - 1);
    const k1 = Math.min(c.bids.length - 1, Math.floor((pHi - c.p0) / c.bin) - 1);
    return [k0, k1] as const;
  };
  let total = 0;
  for (let i = a; i <= b; i++) {
    const c = cols[i];
    if (!c) continue;
    const [k0, k1] = rows(c);
    if (k1 >= k0) total += (k1 - k0 + 1) * 2;
  }
  const stride = Math.max(1, Math.floor(total / 400_000));
  const nz = new Float32Array(2 * Math.ceil(total / 2 / stride));
  let count = 0;
  let n = 0; // counts rows, so a sampled row contributes both its bid and its ask
  for (let i = a; i <= b; i++) {
    const c = cols[i];
    if (!c) continue;
    const [k0, k1] = rows(c);
    if (k1 < k0) continue;
    const first = k0 + (stride - n % stride) % stride;
    n += k1 - k0 + 1;
    for (let k = first; k <= k1; k += stride) {
      const bid = c.bids[k]!, ask = c.asks[k]!;
      if (bid > 0) nz[count++] = bid;
      if (ask > 0) nz[count++] = ask;
    }
  }
  return windowOf(nz, count);
}
