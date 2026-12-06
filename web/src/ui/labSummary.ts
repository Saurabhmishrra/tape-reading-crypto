import { MIN_N } from '../grade/gradeFor';
import type { Coin, ScoreRow, Scorecard } from '../types';

export interface SummaryParts { before: string; strong: string; after: string }

const total = (r: ScoreRow) => r.side === '*' && r.bucket === '*';
const enough = (r: ScoreRow | undefined): r is ScoreRow => !!r && r.n >= MIN_N && r.verdict !== 'too_few';
const directional = (r: ScoreRow) => r.verdict === 'beats' || r.verdict === 'worse';

/**
 * The drawer bar's one sentence, in parts so the "held less often" count can be bold.
 * A type counts by the rule `gradeFor` uses: the live row when it is confirmed, else the reference row.
 * A live row that points one way but is not confirmed is an early lead; it is never counted as random.
 */
export function labSummaryParts(live: Scorecard | null, ref: Scorecard | null, coin: Coin): SummaryParts {
  const key = (r: ScoreRow) => `${r.type}|${r.scope}`;
  const pick = (card: Scorecard | null) => new Map((card?.rows ?? []).filter(r => r.coin === coin && total(r)).map(r => [key(r), r]));
  const liveRows = pick(live), refRows = pick(ref);
  let types = 0, less = 0, more = 0, early = 0;
  for (const k of new Set([...liveRows.keys(), ...refRows.keys()])) {
    const l = liveRows.get(k), r = refRows.get(k);
    const row = enough(l) && l.confirmed ? l : enough(r) ? r : undefined;
    if (row) {
      types++;
      if (row.verdict === 'worse') less++;
      else if (row.verdict === 'beats') more++;
    }
    if (enough(l) && !l.confirmed && directional(l) && !(row && directional(row))) early++;
  }
  const lead = !early ? '' : early === 1 ? ' 1 more is an early lead, not yet confirmed.'
    : ` ${early} more are early leads, not yet confirmed.`;
  if (!types) return { before: 'No level type has enough data yet.', strong: '', after: lead };
  const n = (count: number) => count === 0 ? 'none' : String(count);
  return {
    before: `Of ${types} level ${types === 1 ? 'type' : 'types'} with enough data, `,
    strong: `${n(less)} held less often than random`,
    after: ` and ${n(more)} held more often.${lead}`,
  };
}

export function labSummary(live: Scorecard | null, ref: Scorecard | null, coin: Coin): string {
  const { before, strong, after } = labSummaryParts(live, ref, coin);
  return before + strong + after;
}
