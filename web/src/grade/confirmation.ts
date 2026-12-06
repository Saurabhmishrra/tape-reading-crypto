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

/**
 * Ruling R16, shared with grader/stats.py `confirm` and contract/fixtures/confirmation_vectors.json.
 * `blocks` maps rowKey(row) to [block, sum of d, count] triples. A row is exploratory when n >= 20, it spans at
 * least 10 blocks, and the interval from its oldest 70% of blocks excludes 0. It is confirmed when its newest 30%
 * of blocks, block-bootstrapped, put at most the Holm threshold of draws on the wrong side of 0, with Holm applied
 * across the exploratory rows only. Sets `exploratory` and `confirmed` on every row.
 */
export function confirm<T extends Pick<ScoreRow, 'coin' | 'type' | 'scope' | 'side' | 'bucket' | 'n'>>(
  rows: T[], blocks: Record<string, BlockSum[]>,
): (T & { exploratory: boolean; confirmed: boolean })[] {
  const out = rows as (T & { exploratory: boolean; confirmed: boolean })[];
  const pending: [number, number][] = [];
  out.forEach((row, index) => {
    row.exploratory = row.confirmed = false;
    const ordered = [...(blocks[rowKey(row)] ?? [])].sort((a, b) => a[0] - b[0]);
    if (row.n < MIN_N || ordered.length < MIN_BLOCKS) return;
    const k = holdoutCount(ordered.length), cut = ordered.length - k;
    const [lo, hi] = interval(ordered.slice(0, cut).map(b => [b[1], b[2]]));
    if (!(lo > 0 || hi < 0)) return;
    row.exploratory = true;
    const direction = lo > 0 ? 1 : -1;
    const wrong = draws(ordered.slice(cut).map(b => [b[1], b[2]])).filter(m => m * direction <= 0).length;
    pending.push([index, wrong / DRAWS]);
  });
  for (const i of holm(pending.map(p => p[1]))) out[pending[i]![0]]!.confirmed = true;
  return out;
}
