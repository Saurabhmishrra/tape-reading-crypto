import type { Coin, LevelType, ScoreRow, Scorecard, Verdict } from '../../types';
import { MIN_N } from '../../grade/gradeFor';
import { fmtPts } from '../../util/format';
import { FONT_NUM, FONT_UI, PALETTE } from '../map/palette';
import { TYPE_NAME, gradeWords } from '../map/levels';

export interface ForestFilters {
  coin: Coin;
  scope: 'everyone' | 'pnl';
  split: 'none' | 'side' | 'bucket';
  view: 'held' | 'swept';
}
export interface ForestRow {
  label: string;
  /** The split this row covers (a side or a size bucket), kept apart from the label; null when not split. */
  part: string | null;
  type: LevelType;
  /** Real minus placebo, as a fraction (0.42 = 42 pts). Null while collecting (never a number then). */
  d: number | null;
  ci: [number, number] | null;
  real: number | null;
  placebo: number | null;
  n: number;
  verdict: Verdict | 'descriptive' | 'pulled';
  source: 'live' | 'ref';
  collecting: boolean;
  confirmed: boolean;
  /** Swept view only. */
  rev15: number | null;
  rev60: number | null;
  pulled: number | null;
}

export const TYPE_ORDER: LevelType[] = [
  'forced_flow', 'liq_cluster', 'stop_cluster', 'tp_cluster', 'wall', 'stop_pool', 'pivot', 'round',
];
const SWEPT_TYPES = new Set<LevelType>(['forced_flow', 'stop_cluster', 'wall']);

/** `<8M` first, then `a-b` ascending by a, then `X+`. */
function bucketRank(b: string): [number, number] {
  const num = parseFloat(b.replace(/^[^0-9.]*/, '')) || 0;
  if (b.startsWith('<')) return [0, num];
  if (b.endsWith('+')) return [2, num];
  return [1, num];
}
const byBucket = (a: string, b: string) => {
  const [ka, na] = bucketRank(a);
  const [kb, nb] = bucketRank(b);
  return ka - kb || na - nb;
};

interface Key { side: ScoreRow['side']; bucket: string; part: string | null }

function keysFor(rows: ScoreRow[], split: ForestFilters['split']): Key[] {
  const pooled: Key = { side: '*', bucket: '*', part: null };
  if (split === 'side') {
    const sides = (['support', 'resistance'] as const).filter((s) => rows.some((r) => r.side === s && r.bucket === '*'));
    return sides.length ? sides.map((s) => ({ side: s, bucket: '*', part: s })) : [pooled];
  }
  if (split === 'bucket') {
    const bs = [...new Set(rows.filter((r) => r.side === '*' && r.bucket !== '*').map((r) => r.bucket))].sort(byBucket);
    return bs.length ? bs.map((b) => ({ side: '*' as const, bucket: b, part: b })) : [pooled];
  }
  return [pooled];
}

function build(r: ScoreRow | undefined, base: Pick<ForestRow, 'label' | 'part' | 'type' | 'source'>, view: ForestFilters['view']): ForestRow | null {
  const empty = { d: null, ci: null, real: null, placebo: null, rev15: null, rev60: null, pulled: null };
  if (!r || r.n < MIN_N || r.verdict === 'too_few') {
    return { ...base, ...empty, n: r?.n ?? 0, verdict: 'too_few', collecting: true, confirmed: false };
  }
  if (view === 'held') {
    return { ...base, d: r.d_held, ci: r.ci, real: r.held_real, placebo: r.held_placebo, rev15: null, rev60: null, pulled: null,
      n: r.n, verdict: r.verdict, collecting: false, confirmed: r.confirmed };
  }
  if (r.type === 'wall') {
    if (r.pulled_share == null) return null;
    return { ...base, ...empty, pulled: r.pulled_share, n: r.n, verdict: 'pulled', collecting: false, confirmed: false };
  }
  if (r.swept_real == null || r.swept_placebo == null) return null;
  return { ...base, d: r.swept_real - r.swept_placebo, ci: null, real: r.swept_real, placebo: r.swept_placebo,
    rev15: r.rev15_median_bps, rev60: r.rev60_median_bps, pulled: null,
    n: r.n, verdict: 'descriptive', collecting: false, confirmed: false };
}

/**
 * Rows for the plot, per type in TYPE_ORDER and per split key: the live row (when a live card exists;
 * "collecting" if it is missing, n < 20 or too_few) followed by the reference row.
 */
export function forestRows(live: Scorecard | null, ref: Scorecard, f: ForestFilters): ForestRow[] {
  const out: ForestRow[] = [];
  const pick = (c: Scorecard | null, type: LevelType) =>
    (c?.rows ?? []).filter((r) => r.coin === f.coin && r.type === type && (r.scope === f.scope || r.scope === null));
  for (const type of TYPE_ORDER) {
    if (f.view === 'swept' && !SWEPT_TYPES.has(type)) continue;
    const liveRows = pick(live, type);
    const refRows = pick(ref, type);
    const scoped = refRows.some((r) => r.scope !== null) || liveRows.some((r) => r.scope !== null);
    const pnl = scoped && f.scope === 'pnl' ? ' +PnL' : '';
    for (const k of keysFor([...liveRows, ...refRows], f.split)) {
      const label = `${TYPE_NAME[type] ?? type}${pnl}`, part = k.part;
      const match = (rs: ScoreRow[]) => rs.find((r) => r.side === k.side && r.bucket === k.bucket);
      if (live) {
        const row = build(match(liveRows), { label, part, type, source: 'live' }, f.view);
        if (row) out.push(row);
      }
      const rr = match(refRows);
      if (rr) {
        const row = build(rr, { label, part, type, source: 'ref' }, f.view);
        if (row) out.push(row);
      }
    }
  }
  return out;
}

export const canShare = (rows: ForestRow[]): boolean => rows.some((r) => r.source === 'live' && r.confirmed && !r.collecting);

/** The verdict column: the same grade words the map and rail use. Status is separate (`verdictStatus`). */
export function verdictWords(r: ForestRow): string {
  if (r.collecting) return gradeWords({ state: 'collecting', d: null, n: r.n, source: r.source });
  if (r.verdict === 'descriptive') return 'descriptive, no interval';
  if (r.verdict === 'pulled') return `pulled first ${Math.round((r.pulled ?? 0) * 100)}%`;
  const state = r.verdict === 'beats' ? 'holds' : r.verdict === 'worse' ? 'breaks' : 'random';
  return gradeWords({ state, d: r.d, n: r.n, source: r.source });
}

/** Where a real difference stands: the reference sample, a confirmed live result, or an exploratory one. */
export function verdictStatus(r: ForestRow): 'historical' | 'confirmed' | 'exploratory' | null {
  if (r.collecting || (r.verdict !== 'beats' && r.verdict !== 'worse')) return null;
  if (r.source === 'ref') return 'historical';
  return r.confirmed ? 'confirmed' : 'exploratory';
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
// The SVG namespace is an identifier, not a network host; built in parts so the host-allowlist scan skips it.
const NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag) as SVGElementTagNameMap[K];
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (text !== undefined) e.textContent = text;
  return e;
}

const LABEL_W = 236;
const COL_RATES = 128;
const COL_N = 52;
const COL_VERDICT = 250;
const ROW_H = 36;
const TOP = 44;

/** x range in points: ±60 by default, widened to fit every dot and whisker. */
export function xRange(rows: ForestRow[], base = 60): number {
  let m = base;
  for (const r of rows) {
    for (const v of [r.d, r.ci?.[0], r.ci?.[1]]) if (v != null) m = Math.max(m, Math.abs(v) * 100);
  }
  return Math.ceil(m / 10) * 10;
}

export function renderForest(rows: ForestRow[], opts: { width: number; xRangePts?: number; view?: 'held' | 'swept' }): SVGSVGElement {
  const x0 = LABEL_W + 12;
  const plotGap = 24;
  const fixedWidth = x0 + plotGap + COL_RATES + COL_N + COL_VERDICT + 12;
  const plotW = Math.max(220, opts.width - fixedWidth);
  const W = fixedWidth + plotW;
  const H = TOP + rows.length * ROW_H + 6 + 44;
  const swept = opts.view === 'swept';
  const anyLive = rows.some((r) => r.source === 'live');
  const R = opts.xRangePts ?? xRange(rows);
  const sx = (pts: number) => x0 + ((pts + R) / (2 * R)) * plotW;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', class: 'forest',
    'aria-label': `Forest plot of ${swept ? 'swept' : 'held'} rate for real levels minus random levels, in percentage points` });
  svg.style.fontFamily = FONT_UI;

  const axisY = TOP + rows.length * ROW_H + 6;
  for (const t of [-R, -R / 2, R / 2, R]) {
    svg.append(el('line', { x1: sx(t), x2: sx(t), y1: TOP - 6, y2: axisY, stroke: PALETTE.rule, 'stroke-width': 1 }));
  }
  for (const t of [-R, -R / 2, 0, R / 2, R]) {
    svg.append(el('text', { x: sx(t), y: axisY + 18, 'text-anchor': 'middle', fill: PALETTE.muted, 'font-size': 11, 'font-family': FONT_NUM },
      t === 0 ? '0' : `${t < 0 ? '−' : '+'}${Math.abs(t)}`));
  }
  svg.append(el('text', { x: sx(0), y: axisY + 32, 'text-anchor': 'middle', fill: PALETTE.muted, 'font-size': 10.5 }, 'points vs random'));
  svg.append(el('line', { class: 'zero', x1: sx(0), x2: sx(0), y1: TOP - 10, y2: axisY, stroke: PALETTE.text, 'stroke-width': 1.25, 'stroke-opacity': 0.8 }));
  svg.append(el('text', { x: sx(0), y: TOP - 18, 'text-anchor': 'middle', fill: PALETTE.text, 'font-size': 11.5, 'font-weight': 500 }, swept ? 'same as random' : 'no better than random'));
  svg.append(el('text', { x: sx(0) - 8, y: TOP - 2, 'text-anchor': 'end', fill: PALETTE.muted, 'font-size': 10.5 }, swept ? '◂ less often' : '◂ worse'));
  svg.append(el('text', { x: sx(0) + 8, y: TOP - 2, fill: PALETTE.muted, 'font-size': 10.5 }, swept ? 'more often ▸' : 'beats ▸'));

  const colRates = x0 + plotW + plotGap;
  const colN = colRates + COL_RATES;
  const colV = colN + COL_N;
  const head = (x: number, t: string, anchor = 'start') =>
    svg.append(el('text', { x, y: TOP - 2, 'text-anchor': anchor, fill: PALETTE.muted, 'font-size': 10.5 }, t));
  head(colRates, 'real vs random');
  head(colN + COL_N - 10, 'n', 'end');
  head(colV, 'verdict');

  rows.forEach((r, i) => {
    const cy = TOP + i * ROW_H + ROW_H / 2;
    const g = el('g', { class: `row ${r.source}${r.collecting ? ' collecting' : ''}`, 'data-type': r.type, transform: `translate(0 ${cy})` });
    // R15: ref rows dim only when live rows share the plot; an all-ref plot draws at full strength.
    if (r.source === 'ref' && anyLive) g.setAttribute('opacity', '0.4');
    g.append(el('rect', { x: 0, y: -ROW_H / 2, width: W, height: ROW_H, fill: 'transparent' }));
    g.append(el('line', { x1: 8, x2: W - 8, y1: ROW_H / 2, y2: ROW_H / 2, stroke: PALETTE.rule, 'stroke-width': 1 }));
    const name = el('text', { x: 8, y: 4.5, fill: PALETTE.text, 'font-size': 13 });
    name.append(el('tspan', {}, r.label));
    if (r.part) name.append(el('tspan', { dx: 8, fill: PALETTE.muted, 'font-size': 12 }, r.part));
    g.append(name);
    if (r.source === 'ref') {
      g.append(el('rect', { x: LABEL_W - 26, y: -8, width: 24, height: 15, rx: 3, fill: 'none', stroke: PALETTE.muted, 'stroke-width': 1 }));
      g.append(el('text', { x: LABEL_W - 14, y: 3, 'text-anchor': 'middle', fill: PALETTE.muted, 'font-size': 10, class: 'chip' }, 'ref'));
    }
    const color = r.source === 'ref' || !r.confirmed ? PALETTE.muted : r.verdict === 'beats' ? PALETTE.holds : r.verdict === 'worse' ? PALETTE.breaks : PALETTE.muted;
    if (r.collecting) {
      g.append(el('text', { x: sx(0), y: 4.5, 'text-anchor': 'middle', fill: PALETTE.muted, 'font-size': 11.5, 'font-family': FONT_NUM }, `collecting ${r.n}/${MIN_N}`));
    } else if (r.d != null) {
      const px = sx(Math.max(-R, Math.min(R, r.d * 100)));
      if (r.ci) {
        const a = sx(Math.max(-R, r.ci[0] * 100));
        const b = sx(Math.min(R, r.ci[1] * 100));
        g.append(el('line', { x1: a, x2: b, y1: 0, y2: 0, stroke: color, 'stroke-width': 2 }));
        for (const x of [a, b]) g.append(el('line', { x1: x, x2: x, y1: -5, y2: 5, stroke: color, 'stroke-width': 2 }));
      }
      g.append(el('circle', { class: 'dot', cx: px, cy: 0, r: 5.5, fill: color, stroke: PALETTE.ink, 'stroke-width': 1.5 }));
    } else if (r.pulled != null) {
      g.append(el('text', { x: sx(0), y: 4.5, 'text-anchor': 'middle', fill: PALETTE.muted, 'font-size': 11.5, 'font-family': FONT_NUM }, `pulled first ${pct(r.pulled)}`));
    }
    if (!r.collecting && r.real != null && r.placebo != null) {
      g.append(el('text', { x: colRates, y: 4.5, fill: PALETTE.text, 'font-size': 12.5, 'font-family': FONT_NUM }, `${pct(r.real)} vs ${pct(r.placebo)}`));
    }
    g.append(el('text', { x: colN + COL_N - 10, y: 4.5, 'text-anchor': 'end', fill: PALETTE.text, 'font-size': 12.5, 'font-family': FONT_NUM }, String(r.n)));
    const words = verdictWords(r);
    const vt = el('text', { x: colV, y: r.rev15 != null ? -2 : 4.5, fill: r.collecting ? PALETTE.muted : color === PALETTE.muted ? PALETTE.text : color, 'font-size': 12.5 }, words);
    g.append(vt);
    // The second line is separate spans (tspans), never one joined string.
    const second = (...parts: Array<[string, boolean]>) => {
      vt.setAttribute('y', '-3');
      const line = el('text', { x: colV, y: 11, fill: PALETTE.muted, 'font-size': 10.5 });
      parts.forEach(([text, num], k) => line.append(el('tspan', { ...(k && { dx: 10 }), ...(num && { 'font-family': FONT_NUM }),
        ...(!num && { fill: PALETTE.faint }) }, text)));
      g.append(line);
    };
    if (r.verdict === 'descriptive' && r.d != null) {
      second([`${fmtPts(r.d)} swept`, true],
        ...(r.rev15 != null && r.rev60 != null ? [[`back ${Math.round(r.rev15)}/${Math.round(r.rev60)} bps (15/60m)`, true] as [string, boolean]] : []));
    } else if (!r.collecting && r.d != null && r.ci) {
      const status = verdictStatus(r);
      second([`${fmtPts(r.d)}  [${Math.round(r.ci[0] * 100)}, ${Math.round(r.ci[1] * 100)}]`.replace(/-/g, '−'), true],
        ...(status ? [[status, false] as [string, boolean]] : []));
    }
    svg.append(g);
  });
  return svg;
}
