// Adapted from tape_reader/digest.py
import type { EpisodeRow, Scorecard, ScoreRow } from '../types';
import { confirm, holdoutCount, interval, rowKey, type BlockSum } from './confirmation';

const BLOCK = 6 * 60 * 60_000;
const DAY = 24 * 60 * 60_000;
type Block = { sum: number; count: number };
const pairs2 = (blocks: Block[]): [number, number][] => blocks.map(b => [b.sum, b.count]);
export interface Observation { block: number; real: EpisodeRow; placebos: EpisodeRow[]; d: number }

export { holdoutCount };
export function summarize(pairs: Pick<Observation, 'block' | 'd'>[]) {
  const groups = new Map<number, Block>();
  for (const pair of pairs) {
    const b = groups.get(pair.block) ?? { sum: 0, count: 0 };
    b.sum += pair.d;
    b.count++;
    groups.set(pair.block, b);
  }
  const blocks = [...groups.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
  const n = pairs.length;
  const result: { n: number; blocks: number; mean: number; ci: [number, number] | null;
    holdout_mean: number | null; verdict: ScoreRow['verdict'] } = {
    n, blocks: blocks.length, mean: n ? pairs.reduce((sum, p) => sum + p.d, 0) / n : 0, ci: null,
    holdout_mean: null, verdict: 'too_few',
  };
  if (blocks.length < 10) return result;
  const cut = blocks.length - holdoutCount(blocks.length);
  const holdout = blocks.slice(cut);
  const mean = holdout.reduce((sum, b) => sum + b.sum, 0) / holdout.reduce((count, b) => count + b.count, 0);
  const [low, high] = interval(pairs2(blocks.slice(0, cut)));
  result.ci = interval(pairs2(blocks));
  result.holdout_mean = mean;
  result.verdict = low > 0 ? (mean > 0 ? 'beats' : 'not_confirmed')
    : high < 0 ? (mean < 0 ? 'worse' : 'not_confirmed') : 'unclear';
  return result;
}

const held = (row: EpisodeRow) => Number(row.label === 'held' || row.label === 'front_run_hold');
const swept = (row: EpisodeRow) => Number(row.label === 'swept' || row.swept_ms !== null);
const average = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const median = (values: (number | null)[]) => {
  const valid = values.filter((n): n is number => n !== null).sort((a, b) => a - b);
  return valid.length ? (valid[(valid.length - 1) >> 1]! + valid[valid.length >> 1]!) / 2 : null;
};

/** A real wall labelled 'pulled' lost its size by cancellation; placebos cannot be pulled, so the pair is left out of the hold comparison. */
const leftOut = (pair: Observation) => pair.real.type === 'wall' && pair.real.label === 'pulled';

function purgedBlockSums(pairs: Observation[]): BlockSum[] {
  const windows = pairs.map(pair => {
    const episodes = [pair.real, ...pair.placebos];
    return { pair, start: Math.min(...episodes.map(row => row.open_ms)),
      end: Math.max(...episodes.map(row => Math.max(row.close_ms, row.open_ms + 3_600_000 * (row.far == null ? 1 : 2)))) };
  }).sort((a, b) => a.start - b.start || a.end - b.end || a.pair.real.id.localeCompare(b.pair.real.id));
  const sums = new Map<number, BlockSum>();
  let lastEnd = -Infinity;
  for (const { pair, start, end } of windows) {
    if (start <= lastEnd || Math.floor(start / BLOCK) !== pair.block || Math.floor(end / BLOCK) !== pair.block) continue;
    const cell = sums.get(pair.block) ?? [pair.block, 0, 0];
    cell[1] += pair.d;
    cell[2]++;
    sums.set(pair.block, cell);
    lastEnd = end;
  }
  return [...sums.values()];
}

export function scorecardFromRows(rows: EpisodeRow[], now: number): Scorecard {
  const from = now - 28 * DAY;
  const eligible = rows.filter(r => r.status === 'closed' && r.open_ms >= from && r.open_ms <= now);
  const byParent = new Map<string, EpisodeRow[]>();
  for (const p of eligible) {
    if (!p.placebo || p.parent_id === null) continue;
    const children = byParent.get(p.parent_id) ?? [];
    children.push(p);
    byParent.set(p.parent_id, children);
  }
  const groups = new Map<string, { key: Pick<ScoreRow, 'coin' | 'type' | 'scope' | 'side' | 'bucket'>; pairs: Observation[] }>();
  const bucketed = new Set<EpisodeRow['type']>(['wall', 'liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster']);
  for (const real of eligible) {
    if (real.placebo) continue;
    const placebos = byParent.get(real.id);
    if (!placebos?.length) continue;
    const pair = { block: Math.floor(real.open_ms / BLOCK), real, placebos, d: held(real) - average(placebos.map(held)) };
    for (const side of ['*', real.side] as const) {
      const buckets = bucketed.has(real.type) ? ['*', real.bucket] : ['*'];
      for (const bucket of buckets) {
        const key = { coin: real.coin, type: real.type, scope: real.scope, side, bucket };
        const id = JSON.stringify(key);
        const group = groups.get(id) ?? { key, pairs: [] };
        group.pairs.push(pair);
        groups.set(id, group);
      }
    }
  }
  const perBlock: Record<string, BlockSum[]> = {};
  const result = [...groups.values()].map(({ key, pairs: allPairs }): ScoreRow => {
    const pairs = allPairs.filter(p => !leftOut(p));
    const stats = summarize(pairs);
    perBlock[rowKey(key)] = purgedBlockSums(pairs);
    const reals = pairs.map(p => p.real);
    const placebos = pairs.flatMap(p => p.placebos);
    const heldReal = reals.length ? average(reals.map(held)) : 0;
    const hasSweep = (key.type === 'stop_cluster' || key.type === 'forced_flow') && reals.length > 0;
    const hits = reals.filter(swept);
    return { ...key, n: stats.n, blocks: stats.blocks, held_real: heldReal, held_placebo: heldReal - stats.mean,
      d_held: stats.mean, ci: stats.ci, holdout_mean: stats.holdout_mean, verdict: stats.verdict,
      confirmed: false,
      swept_real: hasSweep ? average(reals.map(swept)) : null,
      swept_placebo: hasSweep ? average(placebos.map(swept)) : null,
      rev15_median_bps: hasSweep ? median(hits.map(r => r.rev15_bps)) : null,
      rev60_median_bps: hasSweep ? median(hits.map(r => r.rev60_bps)) : null,
      pulled_share: key.type === 'wall' ? average(allPairs.map(p => Number(p.real.label === 'pulled'))) : null };
  });
  confirm(result, perBlock);
  return { version: 1, source: 'device', generated_ms: now, window: { from_ms: from, to_ms: now, days: 28 }, rows: result };
}
