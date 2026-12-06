import type { Coin, LevelType, ScoreRow, Scope, Scorecard } from '../types';

export interface Grade {
  state: 'holds' | 'breaks' | 'random' | 'exploratory' | 'collecting';
  d: number | null;
  n: number;
  source: 'live' | 'ref' | 'device';
}
export const MIN_N = 20;

function find(card: Scorecard | null | undefined, l: { coin: Coin; type: LevelType; scope: Scope }): ScoreRow | null {
  if (!card) return null;
  return card.rows.find((r) => r.coin === l.coin && r.type === l.type && r.scope === l.scope && r.side === '*' && r.bucket === '*') ?? null;
}
const enough = (r: ScoreRow | null): r is ScoreRow => !!r && r.n >= MIN_N && r.verdict !== 'too_few';

function toState(r: ScoreRow): Grade['state'] {
  if (!r.confirmed && (r.verdict === 'beats' || r.verdict === 'worse')) return 'exploratory';
  if (r.verdict === 'beats') return 'holds';
  if (r.verdict === 'worse') return 'breaks';
  return 'random';
}

/**
 * The single grading path. Walls look in `device` then `ref`; every other type looks in `live` then `ref`.
 * When no source has enough data the level is `collecting`, carrying the largest n seen.
 */
export function gradeFor(
  level: { coin: Coin; type: LevelType; scope: Scope },
  live: Scorecard | null,
  ref: Scorecard | null,
  device?: Scorecard | null,
): Grade {
  const order: Array<[Grade['source'], ScoreRow | null]> = level.type === 'wall'
    ? [['device', find(device, level)], ['ref', find(ref, level)]]
    : [['live', find(live, level)], ['ref', find(ref, level)]];
  for (const [source, r] of order) {
    if (enough(r)) return { state: toState(r), d: r.d_held, n: r.n, source };
  }
  const n = Math.max(0, ...order.map(([, r]) => r?.n ?? 0));
  return { state: 'collecting', d: null, n, source: order[0]![0] };
}
