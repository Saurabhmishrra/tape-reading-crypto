// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { PALETTE } from '../src/ui/map/palette';
import { canShare, forestRows, renderForest } from '../src/ui/lab/forest';
import type { ScoreRow, Scorecard } from '../src/types';

const row = (o: Partial<ScoreRow>): ScoreRow => ({
  coin: 'BTC', type: 'forced_flow', scope: 'everyone', side: '*', bucket: '*', n: 100, blocks: 10,
  held_real: 0.5, held_placebo: 0.9, d_held: -0.4, ci: [-0.5, -0.3], holdout_mean: -0.4,
  verdict: 'worse', confirmed: true, swept_real: 0.5, swept_placebo: 0.1,
  rev15_median_bps: 60, rev60_median_bps: 120, pulled_share: null, ...o,
});
const card = (source: Scorecard['source'], rows: ScoreRow[]): Scorecard => ({
  version: 1, source, generated_ms: 0, window: { from_ms: 0, to_ms: 1, days: 1 }, rows,
});
const F = { coin: 'BTC' as const, scope: 'everyone' as const, split: 'none' as const, view: 'held' as const };
const ref = card('tape_reader', [
  row({ type: 'wall', scope: null }), row({ type: 'pivot', scope: null, d_held: 0.01, verdict: 'unclear', confirmed: false }),
  row({}), row({ type: 'forced_flow', scope: 'pnl' }), row({ type: 'liq_cluster', scope: null }),
  row({ type: 'stop_cluster' }), row({ type: 'tp_cluster' }), row({ type: 'stop_pool', scope: null }),
]);

describe('forestRows', () => {
  it('with live=null every row is ref', () => {
    const rows = forestRows(null, ref, F);
    expect(rows.length).toBe(7);
    expect(rows.every((r) => r.source === 'ref')).toBe(true);
  });
  it('keeps historical signals neutral even when the original sample marked them confirmed', () => {
    const rows = forestRows(card('grader', [row({})]), ref, F);
    const svg = renderForest(rows, { width: 960 });
    const color = (source: string) => svg.querySelector('g.' + source + ' .dot')!.getAttribute('fill');
    expect(color('ref')).toBe(PALETTE.muted);
    expect(color('live')).toBe(PALETTE.breaks);
  });
  it('follows the type order', () => {
    expect(forestRows(null, ref, F).map((r) => r.type)).toEqual(
      ['forced_flow', 'liq_cluster', 'stop_cluster', 'tp_cluster', 'wall', 'stop_pool', 'pivot']);
  });
  it('scope filter keeps scope-null types and the chosen scope', () => {
    const rows = forestRows(null, ref, { ...F, scope: 'pnl' });
    expect(rows.map((r) => r.type)).toEqual(['forced_flow', 'liq_cluster', 'wall', 'stop_pool', 'pivot']);
  });
  it('a live row with n=7 is collecting with no number, followed by the ref row', () => {
    const live = card('grader', [row({ n: 7 })]);
    const rows = forestRows(live, ref, F).filter((r) => r.type === 'forced_flow');
    expect(rows.map((r) => r.source)).toEqual(['live', 'ref']);
    expect(rows[0]!.collecting).toBe(true);
    expect(rows[0]!.d).toBeNull();
    expect(rows[0]!.ci).toBeNull();
    expect(rows[0]!.real).toBeNull();
    expect(rows[0]!.n).toBe(7);
    expect(rows[1]!.d).toBeCloseTo(-0.4);
  });
  it('a live row missing entirely still appears as collecting n=0', () => {
    const live = card('grader', []);
    const rows = forestRows(live, ref, F).filter((r) => r.type === 'wall');
    expect(rows[0]).toMatchObject({ source: 'live', collecting: true, n: 0, d: null });
  });
  it('split by side gives support then resistance', () => {
    const r2 = card('tape_reader', [
      row({ side: 'resistance' }), row({ side: 'support' }), row({ type: 'wall', scope: null }),
    ]);
    const rows = forestRows(null, r2, { ...F, split: 'side' });
    expect(rows.map((r) => [r.label, r.part])).toEqual([['Forced flow', 'support'], ['Forced flow', 'resistance'], ['Wall', null]]);
  });
  it('split by bucket orders <X, a-b ascending, then X+', () => {
    const r2 = card('tape_reader', ['16M+', '8-16M', '<8M', '16-32M'].map((bucket) => row({ bucket })));
    const rows = forestRows(null, r2, { ...F, split: 'bucket' });
    expect(rows.map((r) => r.part)).toEqual(['<8M', '8-16M', '16-32M', '16M+']);
  });
  it('swept view: swept difference, no interval, walls show pulled share without a dot', () => {
    const r2 = card('tape_reader', [row({}), row({ type: 'wall', scope: null, pulled_share: 0.22, swept_real: null, swept_placebo: null }), row({ type: 'pivot', scope: null })]);
    const rows = forestRows(null, r2, { ...F, view: 'swept' });
    expect(rows.map((r) => r.type)).toEqual(['forced_flow', 'wall']);
    expect(rows[0]!.d).toBeCloseTo(0.4);
    expect(rows[0]!.ci).toBeNull();
    expect(rows[0]!.rev15).toBe(60);
    expect(rows[1]!.d).toBeNull();
    expect(rows[1]!.pulled).toBe(0.22);
  });
});

describe('canShare', () => {
  it('false without confirmed live rows, true with one', () => {
    expect(canShare(forestRows(null, ref, F))).toBe(false);
    expect(canShare(forestRows(card('grader', [row({ confirmed: false })]), ref, F))).toBe(false);
    expect(canShare(forestRows(card('grader', [row({})]), ref, F))).toBe(true);
  });
});

describe('renderForest', () => {
  it('draws one g.row per row and a zero line', () => {
    const rows = forestRows(card('grader', [row({ n: 7 })]), ref, F);
    const svg = renderForest(rows, { width: 900 });
    expect(svg.querySelectorAll('g.row').length).toBe(rows.length);
    expect(svg.querySelector('line.zero')).not.toBeNull();
    expect(svg.textContent).toContain('no better than random');
    expect(svg.textContent).toContain('collecting 7/20');
    expect(svg.querySelectorAll('g.row.ref').length).toBe(rows.filter((r) => r.source === 'ref').length);
  });
});

describe('renderForest opacity and wording (R15)', () => {
  const dimmed = (svg: SVGSVGElement) => svg.querySelectorAll('g.row[opacity]').length;
  it('all-ref plot is not dimmed but keeps the ref chip', () => {
    const svg = renderForest(forestRows(null, ref, F), { width: 900 });
    expect(dimmed(svg)).toBe(0);
    expect(svg.querySelectorAll('text.chip').length).toBeGreaterThan(0);
  });
  it('mixed plot dims the ref rows only', () => {
    const rows = forestRows(card('grader', [row({})]), ref, F);
    const svg = renderForest(rows, { width: 900 });
    expect(dimmed(svg)).toBe(rows.filter((r) => r.source === 'ref').length);
    expect(svg.querySelectorAll('g.row.live[opacity]').length).toBe(0);
  });
  it('swept view uses swept wording, held view unchanged', () => {
    const rows = forestRows(null, ref, { ...F, view: 'swept' });
    const svg = renderForest(rows, { width: 900, view: 'swept' });
    const t = svg.textContent!;
    expect(t).toContain('same as random');
    expect(t).toContain('less often');
    expect(t).not.toContain('no better than random');
    expect(svg.getAttribute('aria-label')).toContain('swept rate');
    expect(renderForest(rows, { width: 900 }).textContent).toContain('no better than random');
  });
  it('all text stays inside the svg width and the axis title inside its height', () => {
    const svg = renderForest(forestRows(null, ref, F), { width: 1200 });
    const [, , W, H] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(W).toBe(1200);
    expect(Number(svg.getAttribute('width'))).toBe(W);
    const title = [...svg.querySelectorAll('text')].find((t) => t.textContent === 'points vs random')!;
    expect(Number(title.getAttribute('y'))).toBeLessThan(H! - 4);
  });
});
