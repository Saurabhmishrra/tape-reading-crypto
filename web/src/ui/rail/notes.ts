import { MIN_N } from '../../grade/gradeFor';
import type { TapeNote } from '../../app/state';
import type { Coin } from '../../types';
import { fmtUsd } from '../../util/format';
import { gradeWords, levelName, levelState } from '../map/levels';
import type { GradedLevel } from '../map/renderer';
import { fmtPx, venueLabel } from './format';

/** A tape note: `bold` is the lead phrase, `rest` follows it. Rendered with a <b> and a text node, never as HTML. */
export interface Note { cls: string; bold: string; rest: string }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function move(coin: Coin, from: number, to: number, up: boolean): string {
  const d = Math.abs(to - from);
  const shown = coin === 'BTC' ? String(Math.round(d)) : d.toFixed(2);
  if (!(d > 0) || Number(shown) === 0) return '';
  return ` Moved price ${up ? 'up' : 'down'} about ${shown} ${shown === '1' ? 'dollar' : 'dollars'}.`;
}

/** The copy and style class for one tape note. */
export function noteFor(note: TapeNote, levels: readonly GradedLevel[], coin: Coin): Note {
  if (note.kind === 'sweep') {
    const buy = note.side === 'buy';
    const where = note.venues.length > 1 ? `across ${note.venues.length} venues` : `on ${venueLabel(note.venues[0]!)}`;
    return {
      cls: buy ? 'sweep-b' : 'sweep-s',
      bold: `${buy ? 'Buy' : 'Sell'} sweep ${where}`,
      rest: `, ${fmtUsd(note.usd)} in under 100 ms.${move(coin, note.pxFrom, note.pxTo, buy)}`,
    };
  }
  if (note.kind === 'absorb') {
    const bid = note.side === 'bid';
    return {
      cls: 'absorb',
      bold: `${bid ? 'Bid' : 'Ask'} refilled ${note.refills} times at ${fmtPx(coin, note.px)}`,
      rest: ` while ${fmtUsd(note.takerUsd)} ${bid ? 'sold' : 'bought'} into it.`,
    };
  }
  const level = levels.find(l => l.id === note.levelId);
  if (!level) return { cls: '', bold: `Hit a level at ${fmtPx(coin, note.px)}.`, rest: '' };
  const state = levelState(level.grade);
  const words = gradeWords(level.grade);
  const sized = level.usd ? `${levelName(level)} ${fmtUsd(level.usd)}` : levelName(level);
  const bold = `Hit ${sized} at ${fmtPx(coin, level.price)}.`;
  const same = words === 'held about as often as random';
  if (state === 'collecting') return { cls: '', bold, rest: ` Grading this one: ${level.grade.n} of ${MIN_N} episodes so far.` };
  if (same) return { cls: '', bold, rest: ' This level type holds about as often as random.' };
  return { cls: state === 'breaks' ? 'breaks' : 'holds', bold, rest: ` This level type ${words}.` };
}

/** A grade line starts a sentence: "Held 31 pts less often than random", "Collecting 7 of 20". */
export function gradeLine(level: GradedLevel): string {
  const g = level.grade;
  const base = cap(gradeWords(g));
  return levelState(g) !== 'collecting' && g.n > 0 ? `${base}, n ${g.n}` : base;
}

export { cap };
