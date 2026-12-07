import type { ScoreRow } from '../types';
import { mulberry32 } from './printEpisodes';

/** Exact one-sided sign test on pre-aggregated chronological block effects. */
export function signP(blocks: number[], direction: number): number {
  const nonZero = blocks.filter(b => Math.abs(b) > 1e-10);
  const n = nonZero.length, signs = nonZero.filter(b => b * direction > 0).length;
  let mass = 2 ** -n, probability = 0;
  for (let k = 0; k <= n; k++) {
    if (k >= signs) probability += mass;
    mass *= (n - k) / (k + 1);
  }
  return Math.min(1, probability);
}

export function holm(values: number[], alpha = .05): Set<number> {
  const sorted = values.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const confirmed = new Set<number>();
  for (const [rank, { p, i }] of sorted.entries()) {
    if (p > alpha / (sorted.length - rank)) break;
    confirmed.add(i);
  }
  return confirmed;
}

const DRAWS = 1000;
const MIN_N = 20;
const MIN_BLOCKS = 10;
const MIN_HELDOUT_DAYS = 5;
const EMBARGO_BLOCKS = 1;
const BLOCKS_PER_DAY = 4;
const DAILY_VARIANCE_INFLATION = 3;
export type BlockSum = [block: number, sum: number, count: number];

/** Newest blocks held back: min(max(1, round(0.3 n)), n - 1), rounding half to even like Python. */
export function holdoutCount(blocks: number) {
  const raw = .3 * blocks, lower = Math.floor(raw);
  const k = raw - lower === .5 ? lower + lower % 2 : Math.round(raw);
  return Math.min(Math.max(1, k), blocks - 1);
}

/** Stable key for a scorecard row; `-` stands for a null scope. Shared with grader/stats.py. */
export function rowKey(r: Pick<ScoreRow, 'coin' | 'type' | 'scope' | 'side' | 'bucket'>): string {
  return [r.coin, r.type, r.scope ?? '-', r.side, r.bucket].join('|');
}

/** Sorted pooled means over `DRAWS` resamples of whole blocks (each [sum, count]). */
function draws(blocks: [number, number][]): number[] {
  const rng = mulberry32(1);
  const means: number[] = [];
  for (let i = 0; i < DRAWS; i++) {
    let sum = 0, count = 0;
    for (let pick = 0; pick < blocks.length; pick++) {
      const block = blocks[Math.floor(rng() * blocks.length)]!;
      sum += block[0];
      count += block[1];
    }
    means.push(sum / count);
  }
  return means.sort((a, b) => a - b);
}

/** 95% interval of the pooled mean when whole blocks are resampled. */
export function interval(blocks: [number, number][]): [number, number] {
  const means = draws(blocks);
  return [means[25]!, means[974]!];
}

/** Lanczos log-gamma (g = 7, n = 9). */
export function lgamma(x: number): number {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
  x -= 1;
  let a = c[0]!;
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i]! / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

function betacf(a: number, b: number, x: number): number {
  const tiny = 1e-300, qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  d = 1 / (Math.abs(d) > tiny ? d : tiny);
  let h = d, delta = 1;
  for (let m = 1; m < 300; m++) {
    const m2 = 2 * m;
    for (const aa of [m * (b - m) * x / ((qam + m2) * (a + m2)), -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))]) {
      d = 1 + aa * d;
      d = 1 / (Math.abs(d) > tiny ? d : tiny);
      c = 1 + aa / c;
      if (!(Math.abs(c) > tiny)) c = tiny;
      delta = d * c;
      h *= delta;
    }
    if (Math.abs(delta - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function incBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? front * betacf(a, b, x) / a : 1 - front * betacf(b, a, 1 - x) / b;
}

/** P(T > t) for Student's t with df degrees of freedom. */
export function tSf(t: number, df: number): number {
  const tail = 0.5 * incBeta(df / 2, 0.5, df / (df + t * t));
  return t > 0 ? tail : 1 - tail;
}

/** One-sided t-tail on daily means with variance inflation, alternative on the side of `direction`. */
function tTestP(means: number[], direction: number): number {
  const k = means.length, mean = means.reduce((a, b) => a + b, 0) / k;
  const variance = means.reduce((a, m) => a + (m - mean) ** 2, 0) / (k - 1);
  if (variance <= 1e-24) return 1; // identical block means are too little evidence to confirm
  return tSf(direction * mean / Math.sqrt(DAILY_VARIANCE_INFLATION * variance / k), k - 1);
}

function dailyEffects(heldOut: BlockSum[], split: number) {
  const days = new Map<number, number[]>();
  const firstDay = Math.ceil(split / BLOCKS_PER_DAY);
  for (const [block, effect, count] of heldOut) {
    const day = Math.floor(block / BLOCKS_PER_DAY);
    if (day < firstDay) continue;
    const effects = days.get(day) ?? [];
    effects.push(effect / count);
    days.set(day, effects);
  }
  return [...days.values()].map(effects => effects.reduce((sum, x) => sum + x, 0) / effects.length);
}

export function confirm<T extends Pick<ScoreRow, 'coin' | 'type' | 'scope' | 'side' | 'bucket' | 'n'>>(
  rows: (T & Partial<Pick<ScoreRow, 'verdict'>>)[], blocks: Record<string, BlockSum[]>,
): (T & { exploratory: boolean; confirmed: boolean })[] {
  const out = rows as (T & Partial<Pick<ScoreRow, 'verdict'>> & { exploratory: boolean; confirmed: boolean })[];
  const pending: [number, number][] = [];
  out.forEach((row, index) => {
    row.exploratory = row.confirmed = false;
    const ordered = [...(blocks[rowKey(row)] ?? [])].sort((a, b) => a[0] - b[0]);
    if (row.n < MIN_N || ordered.length < MIN_BLOCKS) return;
    const k = holdoutCount(ordered.length), cut = ordered.length - k;
    const split = ordered[cut]![0];
    const discovery = ordered.slice(0, cut).filter(b => b[0] < split - EMBARGO_BLOCKS);
    if (!discovery.length) return;
    const [lo, hi] = interval(discovery.map(b => [b[1], b[2]]));
    if (!(lo > 0 || hi < 0)) return;
    row.exploratory = true;
    const direction = lo > 0 ? 1 : -1;
    const heldOut = dailyEffects(ordered.slice(cut), split);
    const agrees = row.verdict === undefined || row.verdict === (direction > 0 ? 'beats' : 'worse');
    pending.push([index, agrees && heldOut.length >= MIN_HELDOUT_DAYS ? tTestP(heldOut, direction) : 1]);
  });
  for (const i of holm(pending.map(p => p[1]))) out[pending[i]![0]]!.confirmed = true;
  return out;
}
