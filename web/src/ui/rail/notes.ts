import { MIN_N } from '../../grade/gradeFor';
import type { TapeNote } from '../../app/state';
import type { Coin } from '../../types';
import { fmtUsd } from '../../util/format';
import { gradeWords, levelName, levelState } from '../map/levels';
import type { GradedLevel } from '../map/renderer';
import { fmtPx, venueLabel } from './format';

/** A tape note: `bold` is the lead phrase, `rest` follows it. Rendered with a <b> and a text node, never as HTML. */
export interface Note { cls: string; bold: string; rest: string; title?: string }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function move(coin: Coin, from: number, to: number, up: boolean): string {
  const d = Math.abs(to - from);
  const shown = coin === 'BTC' ? String(Math.round(d)) : d.toFixed(2);
  if (!(d > 0) || Number(shown) === 0) return '';
  return ` Moved price ${up ? 'up' : 'down'} about ${shown} ${shown === '1' ? 'dollar' : 'dollars'}.`;
}

const shortWallet = (w: string) => w.length > 12 ? `${w.slice(0, 6)}…${w.slice(-4)}` : w;

function algoNote(a: Extract<TapeNote, { kind: 'algo' }>, coin: Coin): Note {
  const buy = a.side === 'buy', wallet = shortWallet(a.wallet);
  const mins = Math.max(1, Math.round((a.last - a.start) / 60_000));
  const base = `${wallet} · `;
  const cls = `${buy ? 'algo-b' : 'algo-s'}${a.live ? '' : ' ended'}`;
  const ended = a.live ? '' : ' ended';
  if (a.type === 'twap') {
    const every = a.everyMs ? ` · every ${Math.round(a.everyMs / 1000)} s` : '';
    return {
      cls,
      bold: a.live ? `HL TWAP ${buy ? 'buying' : 'selling'}` : `HL TWAP ${buy ? 'buy' : 'sell'} ended`,
      rest: ` · ${base}${a.count} slices · ${fmtUsd(a.usd)} · avg ${fmtPx(coin, a.avgPx)}${every} · ${mins} min`,
      title: `${a.wallet}\nSame wallet, a slice every 30 s with no order ID: Hyperliquid's own TWAP.`,
    };
  }
  if (a.type === 'slicing') {
    return {
      cls,
      bold: `HL wallet slicing ${buy ? 'buys' : 'sells'}${ended}`,
      rest: ` · ${base}${a.count} orders · ${fmtUsd(a.usd)} · avg ${fmtPx(coin, a.avgPx)} · ${mins} min`,
      title: `${a.wallet}\nOne wallet sending many separate ${buy ? 'buy' : 'sell'} orders and never the other way: a big order cut up by hand or by a bot.`,
    };
  }
  const bps = Math.round(((a.lastPx - a.firstPx) / a.firstPx) * 10_000);
  return {
    cls,
    bold: `HL ${buy ? 'bid chasing up' : 'ask chasing down'}${ended}`,
    rest: ` · ${base}${a.count} fills · ${fmtUsd(a.usd)} · ${fmtPx(coin, a.firstPx)} → ${fmtPx(coin, a.lastPx)} (${bps >= 0 ? '+' : '−'}${Math.abs(bps)} bps) · ${mins} min`,
    title: `${a.wallet}\nA resting ${buy ? 'bid' : 'ask'} filled again and again while its price follows the market ${buy ? 'up' : 'down'}, one-sided. Likely a limit chase, not certain.`,
  };
}

/** The copy and style class for one tape note. */
export function noteFor(note: TapeNote, coin: Coin): Note {
  if (note.kind === 'sweep') {
    const buy = note.side === 'buy';
    const where = note.venues.length > 1 ? `across ${note.venues.length} venues` : `on ${venueLabel(note.venues[0]!)}`;
    const event = note.prints === 1 ? 'print' : note.pxFrom === note.pxTo ? 'burst' : 'sweep';
    return {
      cls: buy ? 'sweep-b' : 'sweep-s',
      bold: `${buy ? 'Buy' : 'Sell'} ${event} ${where}`,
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
  if (note.kind === 'algo') return algoNote(note, coin);
  const level = note.level;
  const state = levelState(level.grade);
  const words = gradeWords(level.grade);
  const sized = level.usd ? `${levelName(level)} ${fmtUsd(level.usd)}` : levelName(level);
  const bold = `Hit ${sized} at ${fmtPx(coin, level.price)}.`;
  if (state === 'collecting') return { cls: '', bold, rest: ` Grading this one: ${level.grade.n} of ${MIN_N} episodes so far.` };
  if (state === 'random') return { cls: '', bold, rest: ' ' + cap(words) + '.' };
  return { cls: state === 'breaks' ? 'breaks' : 'holds', bold, rest: ` This level type ${words}.` };
}

/** A grade line starts a sentence: "Held 31 pts less often than random", "Collecting 7 of 20". */
export function gradeLine(level: GradedLevel): string {
  const g = level.grade;
  const base = cap(gradeWords(g));
  return levelState(g) !== 'collecting' && g.n > 0 ? `${base}, n ${g.n}` : base;
}

export { cap };
