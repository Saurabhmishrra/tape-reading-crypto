import { describe, expect, it } from 'vitest';
import { gradeFor } from '../src/grade/gradeFor';
import type { ScoreRow, Scorecard, Verdict } from '../src/types';

const row = (o: Partial<ScoreRow>): ScoreRow => ({
  coin: 'BTC', type: 'forced_flow', scope: 'everyone', side: '*', bucket: '*', n: 100, blocks: 10,
  held_real: 0.5, held_placebo: 0.9, d_held: -0.4, ci: [-0.5, -0.3], holdout_mean: -0.4,
  verdict: 'worse', confirmed: true, swept_real: null, swept_placebo: null,
  rev15_median_bps: null, rev60_median_bps: null, pulled_share: null, ...o,
});
const card = (source: Scorecard['source'], rows: ScoreRow[]): Scorecard => ({
  version: 1, source, generated_ms: 0, window: { from_ms: 0, to_ms: 1, days: 1 }, rows,
});
const lv = { coin: 'BTC' as const, type: 'forced_flow' as const, scope: 'everyone' as const };

describe('gradeFor', () => {
  it('uses live when n >= 20', () => {
    const g = gradeFor(lv, card('grader', [row({ n: 20 })]), card('tape_reader', [row({ n: 300, d_held: -0.1 })]));
    expect(g.source).toBe('live');
    expect(g.state).toBe('breaks');
    expect(g.n).toBe(20);
  });
  it('falls back to ref when live n < 20', () => {
    const g = gradeFor(lv, card('grader', [row({ n: 19 })]), card('tape_reader', [row({ n: 300 })]));
    expect(g.source).toBe('ref');
    expect(g.n).toBe(300);
  });
  it('falls back when live verdict is too_few', () => {
    const g = gradeFor(lv, card('grader', [row({ n: 50, verdict: 'too_few' })]), card('tape_reader', [row({})]));
    expect(g.source).toBe('ref');
  });
  it('is collecting when both are missing', () => {
    const g = gradeFor(lv, null, null);
    expect(g).toEqual({ state: 'collecting', d: null, n: 0, source: 'live' });
  });
  it('is collecting with the largest n seen when neither qualifies', () => {
    const g = gradeFor(lv, card('grader', [row({ n: 7, verdict: 'too_few' })]), null);
    expect(g.state).toBe('collecting');
    expect(g.n).toBe(7);
  });
  it('maps verdicts to states', () => {
    const st = (v: Verdict, d = 0) => gradeFor(lv, card('grader', [row({ verdict: v, d_held: d })]), null).state;
    expect(st('beats', 0.1)).toBe('holds');
    expect(st('worse', -0.4)).toBe('breaks');
    expect(st('unclear')).toBe('random');
    expect(st('not_confirmed')).toBe('random');
  });
  it('keeps a directional result exploratory until it is confirmed', () => {
    const exploratory = card('grader', [row({ verdict: 'beats', confirmed: false, d_held: .1 })]);
    expect(gradeFor(lv, exploratory, null).state).toBe('exploratory');
  });
  it('keeps a historical fallback neutral even if its older rule marked it confirmed', () => {
    const live = card('grader', [row({ verdict: 'beats', confirmed: false, exploratory: true, d_held: .1, n: 60 })]);
    const ref = card('tape_reader', [row({ verdict: 'worse', d_held: -0.2, n: 300 })]);
    const g = gradeFor(lv, live, ref);
    expect(g).toMatchObject({ source: 'ref', state: 'exploratory', n: 300 });
  });
  it('uses the live row when it is confirmed', () => {
    const live = card('grader', [row({ verdict: 'beats', confirmed: true, exploratory: true, d_held: .1, n: 60 })]);
    const ref = card('tape_reader', [row({ verdict: 'worse', d_held: -0.2, n: 300 })]);
    expect(gradeFor(lv, live, ref)).toMatchObject({ source: 'live', state: 'holds', n: 60 });
  });
  it('shows an unconfirmed live row when there is no usable reference', () => {
    const live = card('grader', [row({ verdict: 'beats', confirmed: false, exploratory: true, d_held: .1 })]);
    expect(gradeFor(lv, live, null)).toMatchObject({ source: 'live', state: 'exploratory' });
  });
  it('matches scope exactly and only pooled rows', () => {
    const rows = [
      row({ scope: 'pnl', verdict: 'beats', d_held: 0.2 }),
      row({ side: 'support', verdict: 'beats' }),
      row({ bucket: '40-80M', verdict: 'beats' }),
    ];
    expect(gradeFor(lv, card('grader', rows), null).state).toBe('collecting');
  });
  it('walls look in device first, then ref, never live', () => {
    const w = { coin: 'BTC' as const, type: 'wall' as const, scope: null };
    const wr = (o: Partial<ScoreRow>) => row({ type: 'wall', scope: null, ...o });
    const live = card('grader', [wr({ verdict: 'beats', d_held: 0.3 })]);
    const ref = card('tape_reader', [wr({ verdict: 'worse', d_held: -0.1 })]);
    const dev = card('device', [wr({ verdict: 'unclear', d_held: 0 })]);
    expect(gradeFor(w, live, ref, dev).source).toBe('device');
    expect(gradeFor(w, live, ref, null).source).toBe('ref');
    expect(gradeFor(w, live, null, null).state).toBe('collecting');
  });
});
