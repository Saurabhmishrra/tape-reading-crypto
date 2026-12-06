import { PALETTE } from './palette';

export type RGBA = [number, number, number, number];
const hex = (h: string): [number, number, number] => [
  parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16),
];
const RAMP = PALETTE.ramp.map(hex);
const INK = hex(PALETTE.ink);
const BID = hex(PALETTE.bid);
const ASK = hex(PALETTE.ask);
const WHITE: [number, number, number] = [255, 255, 255];

const mix = (a: readonly number[], b: readonly number[], t: number): [number, number, number] => [
  Math.round(a[0]! + (b[0]! - a[0]!) * t),
  Math.round(a[1]! + (b[1]! - a[1]!) * t),
  Math.round(a[2]! + (b[2]! - a[2]!) * t),
];

/** Position 0..1 on a log scale between lo and hi. */
function logT(usd: number, lo: number, hi: number): number {
  const a = Math.log(Math.max(lo, 1e-9));
  const b = Math.log(Math.max(hi, lo * 1.0001));
  return Math.min(1, Math.max(0, (Math.log(usd) - a) / (b - a)));
}

/**
 * Log-scaled colour for a resting-order USD size. `usd <= 0` is transparent.
 * 'size' follows the four-stop ramp; 'sides' fades from ink to the side colour, then to white at the top.
 */
export function heatColor(usd: number, lo: number, hi: number, mode: 'size' | 'sides', side: 'bid' | 'ask'): RGBA {
  if (!(usd > 0)) return [0, 0, 0, 0];
  const t = logT(usd, lo, hi);
  if (mode === 'size') {
    const x = t * (RAMP.length - 1);
    const i = Math.min(RAMP.length - 2, Math.floor(x));
    const c = mix(RAMP[i]!, RAMP[i + 1]!, x - i);
    return [c[0], c[1], c[2], 255];
  }
  const base = side === 'bid' ? BID : ASK;
  const c = t < 0.85 ? mix(INK, base, t / 0.85) : mix(base, WHITE, (t - 0.85) / 0.15);
  return [c[0], c[1], c[2], 255];
}

/** The 50th and 99.5th percentiles of the non-zero cells: the colour window that keeps the map readable. */
export function autoWindow(values: Float32Array[]): { lo: number; hi: number } {
  const nz: number[] = [];
  let total = 0;
  for (const v of values) total += v.length;
  const stride = Math.max(1, Math.floor(total / 400_000)); // cap the sort cost on big grids
  let k = 0;
  for (const v of values) {
    for (let i = 0; i < v.length; i++, k++) {
      const x = v[i]!;
      if (x > 0 && k % stride === 0) nz.push(x);
    }
  }
  if (nz.length === 0) return { lo: 1e4, hi: 1e7 };
  nz.sort((a, b) => a - b);
  const q = (p: number) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))]!;
  const lo = q(0.5);
  const hi = Math.max(q(0.995), lo * 1.5);
  return { lo, hi };
}
