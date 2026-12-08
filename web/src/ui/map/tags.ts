import { levelName, levelState, type LevelState } from './levels';
import type { GradedLevel } from './renderer';

/** One drawn level tag: a single level, or several whose boxes would overlap. */
export interface MergedTag {
  /** Pixel row of the tag's middle price. */
  y: number;
  price: number;
  /** Highest price first. */
  levels: GradedLevel[];
  /** "Round · daily P +1": at most two names, then how many levels they leave out. */
  name: string;
  /** The strongest grade among the levels, which sets the left bar. */
  state: LevelState;
}

export const TAG_H = 20;
const STRENGTH: LevelState[] = ['holds', 'breaks', 'random', 'collecting'];

function build(levels: GradedLevel[], yOf: (price: number) => number): MergedTag {
  const prices = levels.map(l => l.price);
  const price = (Math.min(...prices) + Math.max(...prices)) / 2;
  const names = [...new Set(levels.map(levelName))];
  const shown = new Set(names.slice(0, 2));
  const hidden = levels.filter(l => !shown.has(levelName(l))).length;
  const state = STRENGTH.find(s => levels.some(l => levelState(l.grade) === s)) ?? 'random';
  return { y: yOf(price), price, levels, name: [...shown].join(' · ') + (hidden ? ` +${hidden}` : ''), state };
}

/**
 * Tags never move off their price. Levels whose boxes (all right-aligned, TAG_H tall) would overlap in
 * pixels merge into one tag at their middle price; repeated until no two tags overlap.
 */
export function mergeTags(levels: readonly GradedLevel[], yOf: (price: number) => number, boxH = TAG_H): MergedTag[] {
  let groups = [...levels].sort((a, b) => b.price - a.price).map(l => [l]);
  let tags = groups.map(g => build(g, yOf));
  for (;;) {
    const at = tags.findIndex((t, i) => i > 0 && Math.abs(t.y - tags[i - 1]!.y) < boxH);
    if (at < 0) return tags;
    groups = [...groups.slice(0, at - 1), [...groups[at - 1]!, ...groups[at]!], ...groups.slice(at + 1)];
    tags = groups.map(g => build(g, yOf));
  }
}
