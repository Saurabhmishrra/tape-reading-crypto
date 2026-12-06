import type { Grade } from '../../grade/gradeFor';
import { MIN_N } from '../../grade/gradeFor';
import { fmtPts } from '../../util/format';
import { PALETTE } from './palette';

export interface LevelStyle { dash: number[]; alpha: number; width: number; color: string; tag: string }

/**
 * How a level is drawn, from its grade. Both directions of a real difference from random are solid:
 * that is information. Random is faint and dashed; too little data is dotted.
 */
export function levelStyle(g: Grade): LevelStyle {
  const ref = g.source === 'ref' ? ' · ref' : '';
  switch (g.state) {
    case 'holds':
      return { dash: [], alpha: 1, width: 2, color: PALETTE.holds, tag: `holds ${fmtPts(g.d ?? 0)}${ref}` };
    case 'breaks':
      return { dash: [], alpha: 1, width: 2, color: PALETTE.breaks, tag: `breaks ${fmtPts(g.d ?? 0)}${ref}` };
    case 'exploratory':
      return { dash: [4, 4], alpha: .65, width: 1.25, color: PALETTE.muted, tag: `exploratory ${fmtPts(g.d ?? 0)}${ref}` };
    case 'random':
      return { dash: [7, 5], alpha: 0.4, width: 1, color: PALETTE.random, tag: `≈ random${ref}` };
    default:
      return { dash: [1.5, 4], alpha: 0.55, width: 1.25, color: PALETTE.muted, tag: `collecting ${g.n}/${MIN_N}${ref}` };
  }
}

export const TYPE_NAME: Record<string, string> = {
  forced_flow: 'Forced flow', liq_cluster: 'Liq cluster', stop_cluster: 'Stops', tp_cluster: 'Take-profits',
  stop_pool: 'Stop pool', pivot: 'Pivot', round: 'Round', wall: 'Wall',
};
