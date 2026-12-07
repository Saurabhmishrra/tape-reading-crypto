import type { Grade } from '../../grade/gradeFor';
import { MIN_N } from '../../grade/gradeFor';
import type { Hit } from '../../app/hits';
import { fmtUsd } from '../../util/format';
import { PALETTE } from './palette';
import type { GradedLevel } from './renderer';

/** The four looks a level can have. Unconfirmed ("exploratory") results draw as random: no claim yet. */
export type LevelState = 'breaks' | 'holds' | 'random' | 'collecting';
export interface LevelStyle { state: LevelState; dash: number[]; alpha: number; width: number; color: string }
export interface TagPart { text: string; role: 'name' | 'size' | 'grade' | 'ref' }

export function levelState(g: Grade): LevelState {
  if (g.state === 'breaks' || g.state === 'holds' || g.state === 'collecting') return g.state;
  return 'random';
}

/**
 * How a level is drawn, from its grade (the mockup's rules). Real differences from random are solid,
 * and held-less-often is amber and heavier. Random is dotted grey, collecting is fainter and sparser.
 */
export function levelStyle(g: Grade): LevelStyle {
  const state = levelState(g);
  switch (state) {
    case 'breaks': return { state, dash: [8, 5], alpha: 0.95, width: 2, color: PALETTE.breaks };
    case 'holds': return { state, dash: [], alpha: 0.85, width: 1.5, color: PALETTE.holds };
    case 'random': return { state, dash: [2, 4], alpha: 0.8, width: 1.5, color: PALETTE.random };
    default: return { state, dash: [1, 5], alpha: 0.6, width: 1, color: PALETTE.collecting };
  }
}

/** The grade in words: how often the level held against how often a random price would have. */
export function gradeWords(g: Grade): string {
  const pts = g.d === null ? 0 : Math.round(Math.abs(g.d) * 100);
  switch (levelState(g)) {
    case 'collecting': return `collecting ${g.n} of ${MIN_N}`;
    case 'breaks': return pts ? `held ${pts} pts less often than random` : 'held about as often as random';
    case 'holds': return pts ? `held ${pts} pts more often than random` : 'held about as often as random';
    default: return 'held about as often as random';
  }
}

export const TYPE_NAME: Record<string, string> = {
  forced_flow: 'Forced flow', liq_cluster: 'Liq cluster', stop_cluster: 'Stops', tp_cluster: 'Take-profits',
  stop_pool: 'Stop pool', pivot: 'Pivot', round: 'Round', wall: 'Wall',
};

export function levelName(level: GradedLevel): string {
  if (level.type === 'wall') return level.side === 'support' ? 'Bid wall' : 'Ask wall';
  return level.name ?? TYPE_NAME[level.type] ?? level.type;
}

/** The parts of a level's tag, each drawn or rendered on its own (never joined with separators). */
export function levelTagParts(level: GradedLevel): TagPart[] {
  const parts: TagPart[] = [{ text: levelName(level), role: 'name' }];
  if (level.usd) parts.push({ text: fmtUsd(level.usd), role: 'size' });
  parts.push({ text: gradeWords(level.grade), role: 'grade' });
  if (level.grade.source === 'ref') parts.push({ text: 'ref', role: 'ref' });
  return parts;
}

/** Colour a tag's grade text: the grade colour, except collecting reads as quiet muted text. */
export const gradeTextColor = (s: LevelState): string => (s === 'collecting' ? PALETTE.muted : PALETTE[s]);

export const HIT_FADE_MS = 25_000;
export const HIT_FLOOR = 0.35;

/** Fresh hits are bright (0.95); the alpha falls linearly over 25 s to a floor that holds as long as the hit is in view. */
export const hitAlpha = (ageMs: number) => HIT_FLOOR + 0.6 * Math.max(0, 1 - Math.max(0, ageMs) / HIT_FADE_MS);

export interface HitMark { t: number; price: number; color: string; alpha: number; radius: number }

/** Where and how a hit is drawn, or null when its level is no longer on the map. */
export function hitMark(hit: Hit, levels: readonly GradedLevel[], now: number): HitMark | null {
  const level = levels.find(l => l.id === hit.levelId);
  if (!level) return null;
  const fresh = Math.max(0, 1 - Math.max(0, now - hit.t) / HIT_FADE_MS);
  return { t: hit.t, price: level.price, color: levelStyle(level.grade).color, alpha: hitAlpha(now - hit.t), radius: 5 + 6 * fresh };
}
