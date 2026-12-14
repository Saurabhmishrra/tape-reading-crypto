import { LEVEL_TYPES } from '../config';
import type { LevelSide, LevelType, Scope } from '../types';

export const outcomes = ['front', 'held', 'broken', 'reclaimed'] as const;
export type Outcome = typeof outcomes[number];
export interface Reactions {
  n: number; front: number; held: number; broken: number; later: number; touched_first: number;
  reclaim_n: number; reclaimed: number; ambiguous: number; ordered: number; hold_range: [number, number];
  moves: Record<Outcome, { median_min: number | null; horizons: Record<string, [number, number | null, number | null]> }>;
}
export interface BehaviourRow {
  coin: string; type: LevelType; scope: Scope; side: LevelSide | '*'; real: Reactions; control: Reactions;
}
export interface OrderCoverage { holders: number; checked: number; oldest_ms: number | null; notional_share?: number | null }
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const metric = (n: unknown) => Number.isFinite(n) && Number(n) >= 0;

function valid(r: Reactions) {
  return r && [r.n, r.front, r.held, r.broken, r.later, r.touched_first, r.reclaim_n, r.reclaimed,
    r.ambiguous, r.ordered].every(count) && r.front + r.touched_first <= r.n && r.later <= r.front &&
    r.held + r.broken <= r.touched_first && r.reclaimed <= r.reclaim_n && r.reclaim_n <= r.broken &&
    r.ambiguous <= r.n && r.ordered <= r.n && Array.isArray(r.hold_range) && r.hold_range.length === 2 &&
    r.hold_range.every(count) && r.hold_range[0] <= r.hold_range[1] && r.hold_range[1] <= r.n &&
    outcomes.every(key => {
      const moves = r.moves?.[key];
      return moves && (moves.median_min === null || metric(moves.median_min)) && ['1','5','15'].every(h => {
        const pair = moves.horizons?.[h];
        return Array.isArray(pair) && count(pair[0]) && pair[0] <= r[key] &&
          (pair[0] ? metric(pair[1]) && metric(pair[2]) : pair[1] === null && pair[2] === null);
      });
    });
}
export function readBehaviour(raw: unknown): BehaviourRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(r => r && typeof r.coin === 'string' && LEVEL_TYPES.includes(r.type)
    && ['*','support','resistance'].includes(r.side) && [null,'everyone','pnl'].includes(r.scope)
    && valid(r.real) && valid(r.control) && r.real.n > 0 && r.control.n === 3 * r.real.n);
}
export function readCoverage(raw: unknown): Record<string, OrderCoverage> {
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).filter(([,v]) => count(v?.holders) && count(v.checked)
    && v.checked <= v.holders && (v.checked ? metric(v.oldest_ms) && v.oldest_ms <= 900000 : v.oldest_ms === null)));
}
export function coverageText(c: OrderCoverage) {
  return 'Order checks within 15m at snapshot · ' + c.checked + '/' + c.holders + ' holders'
    + (typeof c.notional_share === 'number' && c.notional_share >= 0 && c.notional_share <= 1
      ? ' · ' + (100 * c.notional_share).toFixed(1) + '% of tracked position value' : '')
    + (c.oldest_ms === null ? '' : ' · oldest check ' + (c.oldest_ms / 60000).toFixed(1) + 'm');
}

export function rate(r: Reactions, key: Outcome | 'none', touchOnly: boolean) {
  const base = key === 'reclaimed' ? r.reclaim_n : touchOnly ? r.touched_first : r.n;
  const value = key === 'none' ? base - r.held - r.broken - (touchOnly ? 0 : r.front) : r[key];
  return { base, value, pct: base && !(touchOnly && key === 'front') ? 100 * value / base : null };
}
