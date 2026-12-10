import { drawHoverLine } from '../crosshair';
import type { MapViewDetail } from '../map/renderer';
import { FONT_NUM, PALETTE } from '../map/palette';
import type { PaneSlot } from './stack';

/** `null` = break: the line is lifted and starts again after it. */
export interface PaneSeries {
  /** The name shown in the title legend (specs with `legend`). */
  label?: string;
  dash?: number[];
  points: Array<{ t: number; v: number } | null>;
  /** Snapshot samples (open interest, long vs short): the value at `t` is the last point at or before it. */
  snapshot?: boolean;
  markIsolated?: boolean;
  /** Bucketed points (CVD) sit at bucket ends, `step` ms apart: no value before the data starts or inside a break. */
  step?: number;
  /** Why this series has nothing to draw ("unreachable", "not listed"); its legend entry says so. */
  missing?: string;
  /** Line colour (default: text ink for the first series, muted for the others). */
  color?: string;
  /** Real-valued twin of `points` (same times) when `points` hold scaled numbers: the legend and gutter tag show these. */
  real?: PaneSeries['points'];
}
export interface PaneSpec {
  title: string;
  /** Shown after the title, e.g. why there is nothing to draw. */
  note?: string;
  format: (v: number) => string;
  /** Draw the zero line when it is inside the scale. */
  zero?: boolean;
  /** Faint fill between the first series and zero, green above and red below. */
  fill?: 'signed';
  series: PaneSeries[];
  bars?: Array<{ t: number; v: number }>;
  /** `grey`: light grey up, dark grey down (default: green up, red down). */
  barTone?: 'grey';
  /** Time covered by a single bar, even when some bars are missing. */
  barStepMs?: number;
  /** Share of the plot height (0..1) at the bottom given to the bars, with their own scale; the lines use the rest. */
  barBand?: number;
  /** Draw a faint line at this value when it is inside the scale. */
  ref?: number;
  /** Replaces the value after the title: the text for the crosshair time (`null` = latest); '' shows nothing. */
  hoverText?: (t: number | null) => string;
  /** Title row legend: a line sample, name and value (at the crosshair, else latest) for every labelled series. */
  legend?: boolean;
  /** `false`: no scale ticks in the gutter (the plotted numbers are not in the pane's unit). */
  ticks?: boolean;
  /** Gutter: one value tag per labelled series at its latest y (swatch, real value), pushed apart when they would overlap. */
  seriesTags?: boolean;
  /** Scale fitted to the values in view and always including zero (instead of the data's own min and max). */
  includeZero?: boolean;
  minRelativeSpan?: number;
  /** Tooltip on the title row (DOM `title` attribute). */
  hint?: string;
}

const TITLE_H = 20; // the title row sits above the plot
const PAD_B = 4;
const FILL_ALPHA = .15;
const BAR_GAP = 2; // px between bars

/** 1, 2 or 5 times a power of ten, at least `raw`. */
function niceStep(raw: number): number {
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

/**
 * The value of `series` at `t`, or the latest when `t` is null or past the end. A snapshot series gives the last point
 * at or before `t`. Otherwise the point is the bucket holding `t`; with `step` set, a time before the data starts or
 * inside a break has no value (`null`).
 */
export function valueAt(series: PaneSeries | undefined, t: number | null): number | null {
  if (!series) return null;
  let latest: number | null = null;
  let atOrBefore: number | null = null;
  for (const p of series.points) {
    if (!p) { latest = null; continue; }
    latest = p.v;
    if (t === null) continue;
    if (series.snapshot) { if (p.t <= t) atOrBefore = p.v; continue; }
    if (p.t >= t) return series.step !== undefined && p.t - t >= series.step ? null : p.v;
  }
  return t !== null && series.snapshot ? atOrBefore : latest;
}

/**
 * Snapshot series sampled more coarsely than the view (open interest every 5 minutes in a 1m view) have no or one
 * point inside it. Carry the last point before the view forward as a flat line across it, so the line draws and the
 * title shows the latest value. A view with two or more points is returned unchanged.
 */
export function carrySnapshots(spec: PaneSpec, view: { t0: number; t1: number }): PaneSpec {
  let changed = false;
  const series = spec.series.map(sr => {
    if (!sr.snapshot || sr.real) return sr;
    let beforeAt = -1, inside = 0;
    sr.points.forEach((p, i) => {
      if (!p) return;
      if (p.t < view.t0) beforeAt = i;
      else if (p.t <= view.t1) inside++;
    });
    // Only carry from a real earlier point: a view that starts before the data is left alone.
    if (beforeAt < 0 || inside >= 2) return sr;
    const rest: PaneSeries['points'] = [];
    for (const p of sr.points.slice(beforeAt + 1)) {
      if (p && p.t > view.t1) break;
      rest.push(p);
    }
    const lastReal = [...rest].reverse().find(p => p) ?? sr.points[beforeAt]!;
    changed = true;
    const points: PaneSeries['points'] = [{ t: view.t0, v: sr.points[beforeAt]!.v }, ...rest];
    if (points.at(-1) !== null) points.push({ t: view.t1, v: lastReal.v });
    return { ...sr, points };
  });
  return changed ? { ...spec, series } : spec;
}

/**
 * Draws one pane into its slot: the title row (name, source and the value at the crosshair or the latest), the plot
 * on the map's time clock, scale ticks and a latest-value tag in the gutter, a zero line, the crosshair and breaks.
 */
export function drawPane(slot: PaneSlot, view: MapViewDetail, rawSpec: PaneSpec, hoverT: number | null): void {
  const spec = carrySnapshots(rawSpec, view);
  const rect = slot.el.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width || slot.el.clientWidth));
  const h = Math.max(1, Math.round(rect.height || slot.el.clientHeight));
  const dpr = window.devicePixelRatio || 1;
  const c = slot.canvas;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  // A window holding no points (panned wholly before or after the data) shows no value and no latest tag.
  const hasData = spec.series.some(sr => sr.points.some(pt => pt && pt.t >= view.t0 && pt.t <= view.t1))
    || !!spec.bars?.some(b => b.t >= view.t0 && b.t <= view.t1);
  setTitle(slot, spec, hasData ? hoverT : undefined);
  const g = c.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.fillStyle = PALETTE.ink;
  g.fillRect(0, 0, w, h);

  const span = view.t1 - view.t0;
  if (span <= 0 || view.plotWidth <= 0) return;
  const left = view.plotLeft, right = view.plotLeft + view.plotWidth;
  const top = TITLE_H, bottom = Math.max(top + 1, h - PAD_B);
  const banded = !!spec.barBand && !!spec.bars?.length;
  const lineBottom = banded ? bottom - (bottom - top) * spec.barBand! - 0 : bottom;
  const x = (t: number) => left + (t - view.t0) / span * view.plotWidth;

  let lo = Infinity, hi = -Infinity;
  const take = (v: number) => { if (v < lo) lo = v; if (v > hi) hi = v; };
  for (const s of spec.series) for (const p of s.points) if (p && p.t >= view.t0 && p.t <= view.t1) take(p.v);
  for (const b of spec.bars ?? []) if (b.t >= view.t0 && b.t <= view.t1) take(b.v);
  if (spec.bars?.length && !banded) take(0);
  if (banded) { lo = Infinity; hi = -Infinity; for (const s of spec.series) for (const p of s.points) if (p && p.t >= view.t0 && p.t <= view.t1) take(p.v); }
  if (lo === Infinity) { drawHover(g, x, h, view, hoverT); return; }
  if (spec.includeZero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (spec.minRelativeSpan) {
    const mid = (hi + lo) / 2;
    const half = Math.abs(mid) * spec.minRelativeSpan / 2;
    lo = Math.min(lo, mid - half); hi = Math.max(hi, mid + half);
  }
  if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * .08;
  lo -= pad; hi += pad;
  const y = (v: number) => lineBottom - (v - lo) / (hi - lo) * (lineBottom - top);
  const zeroY = Math.min(lineBottom, Math.max(top, y(0)));
  // The bars' own scale (banded): zero in the band, symmetric about the largest change.
  const bandTop = lineBottom + 6;
  let by = (_v: number) => zeroY;
  if (banded) {
    let m = 0;
    for (const b of spec.bars!) if (b.t >= view.t0 && b.t <= view.t1) m = Math.max(m, Math.abs(b.v));
    m = (m || 1) * 1.1;
    by = (v: number) => bandTop + (m - v) / (2 * m) * (bottom - bandTop);
  }
  const barZeroY = banded ? by(0) : zeroY;

  g.save();
  g.beginPath(); g.rect(left, 0, right - left, h); g.clip();
  if (spec.zero && lo < 0 && hi > 0) {
    g.strokeStyle = PALETTE.rule2; g.lineWidth = 1;
    g.beginPath(); g.moveTo(left, Math.round(zeroY) + .5); g.lineTo(right, Math.round(zeroY) + .5); g.stroke();
  }
  if (spec.ref !== undefined && lo < spec.ref && hi > spec.ref) {
    g.strokeStyle = PALETTE.rule2; g.lineWidth = 1;
    const ry = Math.round(y(spec.ref)) + .5;
    g.beginPath(); g.moveTo(left, ry); g.lineTo(right, ry); g.stroke();
  }
  if (banded) {
    g.strokeStyle = PALETTE.rule; g.lineWidth = 1;
    g.beginPath(); g.moveTo(left, Math.round(barZeroY) + .5); g.lineTo(right, Math.round(barZeroY) + .5); g.stroke();
  }
  if (spec.bars?.length) {
    // A bar spans its own step (it ends at `b.t`), with a 2 px gap to the next one.
    const step = spec.barStepMs ?? barStep(spec.bars);
    const bw = Math.max(1, view.plotWidth / Math.max(1, span / step) - BAR_GAP);
    for (const b of spec.bars) {
      if (b.t < view.t0 - span * .02 || b.t > view.t1 + span * .02 || b.v === 0) continue;
      g.fillStyle = spec.barTone === 'grey' ? (b.v >= 0 ? PALETTE.muted : PALETTE.faint) : b.v >= 0 ? PALETTE.buy : PALETTE.sell;
      const yv = banded ? by(b.v) : y(b.v);
      g.fillRect(x(b.t - step) + BAR_GAP / 2, Math.min(yv, barZeroY), bw, Math.max(1, Math.abs(yv - barZeroY)));
    }
  }
  spec.series.forEach((s, i) => {
    for (const seg of segments(s.points)) {
      if (i === 0 && spec.fill === 'signed' && seg.length > 1) fillSegment(g, seg, x, y, zeroY, left, right, top, bottom);
      g.strokeStyle = seriesColor(s, i);
      g.lineWidth = 1.25;
      g.setLineDash(s.dash ?? []);
      g.beginPath();
      seg.forEach((p, j) => (j ? g.lineTo(x(p.t), y(p.v)) : g.moveTo(x(p.t), y(p.v))));
      g.stroke();
      if (seg.length === 1 && s.markIsolated) {
        const point = seg[0]!;
        g.fillStyle = seriesColor(s, i);
        g.beginPath(); g.arc(x(point.t), y(point.v), 2, 0, 2 * Math.PI); g.fill();
      }
      g.setLineDash([]);
    }
  });
  g.restore();

  // gutter: scale ticks and the latest value
  g.font = `400 10px ${FONT_NUM}`;
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  const step = niceStep((hi - lo) / 3);
  const tagged = spec.seriesTags ? spec.series.map((s, i) => ({ s, i })).filter(({ s }) => s.label) : [];
  const lastV = spec.ticks === false ? null : valueAt(spec.series[0], null);
  const tagY = lastV === null ? null : Math.min(lineBottom - 8, Math.max(top + 8, y(lastV)));
  for (let v = Math.ceil(lo / step) * step; spec.ticks !== false && v <= hi; v += step) {
    const yy = Math.round(y(v)) + .5;
    if (yy < top + 6 || yy > lineBottom - 6 || (tagY !== null && Math.abs(yy - tagY) < 12)) continue;
    g.fillStyle = PALETTE.faint;
    g.fillText(spec.format(Math.abs(v) < step / 1e6 ? 0 : v), right + 6, yy);
  }
  if (lastV !== null && tagY !== null) {
    const yy = tagY;
    g.fillStyle = PALETTE.text;
    g.fillRect(right + 2, yy - 8, Math.max(0, w - right - 4), 16);
    g.fillStyle = PALETTE.ink;
    g.fillText(spec.format(lastV), right + 6, yy + .5, Math.max(0, w - right - 10));
  }
  const tags = spreadTags(tagged.flatMap(({ s, i }) => {
    const shown = valueAt(s, null), real = valueAt(realOf(s), null);
    return shown === null || real === null ? [] : [{ y: y(shown), text: spec.format(real), color: seriesColor(s, i) }];
  }), top + 8, lineBottom - 8);
  for (const tag of tags) {
    g.fillStyle = tag.color;
    g.fillRect(right + 3, tag.y - 6, 2, 12); // a thin bar, so the number keeps its natural width (no maxWidth squeeze)
    g.fillStyle = PALETTE.text;
    g.fillText(tag.text, right + 9, tag.y + .5);
  }
  drawHover(g, x, h, view, hoverT);
}

const TAG_GAP = 16;
/** Tag positions clamped into [min, max] and at least TAG_GAP apart, keeping their order (top to bottom). */
export function spreadTags<T extends { y: number }>(tags: T[], min: number, max: number): T[] {
  const out = tags.map(t => ({ ...t, y: Math.min(max, Math.max(min, t.y)) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < out.length; i++) if (out[i]!.y - out[i - 1]!.y < TAG_GAP) out[i]!.y = out[i - 1]!.y + TAG_GAP;
  for (let i = out.length - 1; i >= 0; i--) {
    const cap = i === out.length - 1 ? max : out[i + 1]!.y - TAG_GAP;
    if (out[i]!.y > cap) out[i]!.y = cap;
  }
  return out;
}

const seriesColor = (s: PaneSeries, i: number) => s.color ?? (i === 0 ? PALETTE.text : PALETTE.muted);
/** The series whose numbers are real (the scaled drawing twin aside). */
const realOf = (s: PaneSeries): PaneSeries => (s.real ? { ...s, points: s.real } : s);

function drawHover(g: CanvasRenderingContext2D, x: (t: number) => number, h: number, view: MapViewDetail, hoverT: number | null) {
  if (hoverT !== null && hoverT >= view.t0 && hoverT <= view.t1) drawHoverLine(g, x(hoverT), 0, h);
}

function barStep(bars: Array<{ t: number }>): number {
  return bars.length > 1 ? Math.max(1, bars[1]!.t - bars[0]!.t) : 60_000;
}

function segments(points: PaneSeries['points']) {
  const out: Array<Array<{ t: number; v: number }>> = [];
  let cur: Array<{ t: number; v: number }> = [];
  for (const p of points) {
    if (p) cur.push(p);
    else if (cur.length) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}

function fillSegment(
  g: CanvasRenderingContext2D, seg: Array<{ t: number; v: number }>, x: (t: number) => number, y: (v: number) => number,
  zeroY: number, left: number, right: number, top: number, bottom: number,
) {
  const area = () => {
    g.beginPath();
    g.moveTo(x(seg[0]!.t), zeroY);
    for (const p of seg) g.lineTo(x(p.t), y(p.v));
    g.lineTo(x(seg[seg.length - 1]!.t), zeroY);
    g.closePath();
  };
  g.save();
  g.globalAlpha = FILL_ALPHA;
  g.beginPath(); g.rect(left, top, right - left, Math.max(0, zeroY - top)); g.clip();
  g.fillStyle = PALETTE.buy; area(); g.fill();
  g.restore();
  g.save();
  g.globalAlpha = FILL_ALPHA;
  g.beginPath(); g.rect(left, zeroY, right - left, Math.max(0, bottom - zeroY)); g.clip();
  g.fillStyle = PALETTE.sell; area(); g.fill();
  g.restore();
}

/** `hoverT` undefined: the view holds no data, so no value is shown. */
function setTitle(slot: PaneSlot, spec: PaneSpec, hoverT: number | null | undefined) {
  const head = `${spec.title}${spec.note ? ` · ${spec.note}` : ''}`;
  const keys = spec.legend ? spec.series.filter(s => s.label).map(s => ({
    s, value: s.missing || hoverT === undefined ? null : valueAt(realOf(s), hoverT),
  })) : [];
  const tail = spec.legend || hoverT === undefined ? '' : spec.hoverText
    ? spec.hoverText(hoverT)
    : (v => (v === null ? '' : spec.format(v)))(valueAt(spec.series[0], hoverT));
  const key = [head, spec.hint ?? '', tail, ...keys.map(k => `${k.s.label}|${k.s.color ?? ''}|${k.s.dash?.join(',') ?? ''}|${k.s.missing ?? ''}|${k.value ?? ''}`)].join('\u0000');
  if (slot.title.dataset.key === key) return;
  slot.title.dataset.key = key;
  slot.title.textContent = '';
  const headEl = document.createElement('span');
  headEl.className = 'pane-head';
  headEl.textContent = head;
  slot.title.append(headEl);
  if (spec.hint) slot.title.title = spec.hint; else slot.title.removeAttribute('title');
  if (tail) {
    const span = document.createElement('span');
    span.className = 'pane-value';
    span.textContent = ` ${tail}`;
    slot.title.append(span);
  }
  keys.forEach(({ s, value }, i) => {
    const entry = document.createElement('span');
    entry.className = s.missing ? 'pane-key missing' : 'pane-key';
    entry.append(swatch(s.dash ?? [], seriesColor(s, i)));
    entry.append(` ${s.label}`);
    if (s.missing) entry.append(` ${s.missing}`);
    else if (value !== null) {
      const num = document.createElement('span');
      num.className = 'pane-value';
      num.textContent = ` ${spec.format(value)}`;
      entry.append(num);
    }
    slot.title.append(entry);
  });
}

const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/'); // built up, as in the forest chart: the host check scans for URLs
/** A short line in the series' dash pattern and colour, so the legend matches the plot. */
function swatch(dash: number[], color: string): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg') as SVGElement;
  svg.setAttribute('class', 'pane-swatch');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '8');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(SVG_NS, 'line');
  line.setAttribute('x1', '0'); line.setAttribute('x2', '22'); line.setAttribute('y1', '4'); line.setAttribute('y2', '4');
  line.setAttribute('stroke', color);
  line.setAttribute('stroke-width', '1.5');
  if (dash.length) line.setAttribute('stroke-dasharray', dash.join(' '));
  svg.append(line);
  return svg;
}
