import { drawHoverLine } from '../crosshair';
import type { MapViewDetail } from '../map/renderer';
import { FONT_NUM, PALETTE } from '../map/palette';
import type { PaneSlot } from './stack';

/** `null` = break: the line is lifted and starts again after it. */
export interface PaneSeries { label?: string; dash?: number[]; points: Array<{ t: number; v: number } | null> }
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
  /** Share of the plot height (0..1) at the bottom given to the bars, with their own scale; the lines use the rest. */
  barBand?: number;
  /** Draw a faint line at this value when it is inside the scale. */
  ref?: number;
}

const TITLE_H = 20; // the title row sits above the plot
const PAD_B = 4;
const FILL_ALPHA = .15;

/** 1, 2 or 5 times a power of ten, at least `raw`. */
function niceStep(raw: number): number {
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

/** The value of the first series at `t`: the bucket holding `t`, or the latest when `t` is null or past the end. */
export function valueAt(series: PaneSeries | undefined, t: number | null): number | null {
  if (!series) return null;
  let latest: number | null = null;
  for (const p of series.points) {
    if (!p) continue;
    latest = p.v;
    if (t !== null && p.t > t) return p.v;
  }
  return latest;
}

/**
 * Draws one pane into its slot: the title row (name, source and the value at the crosshair or the latest), the plot
 * on the map's time clock, scale ticks and a latest-value tag in the gutter, a zero line, the crosshair and breaks.
 */
export function drawPane(slot: PaneSlot, view: MapViewDetail, spec: PaneSpec, hoverT: number | null): void {
  const rect = slot.el.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width || slot.el.clientWidth));
  const h = Math.max(1, Math.round(rect.height || slot.el.clientHeight));
  const dpr = window.devicePixelRatio || 1;
  const c = slot.canvas;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  setTitle(slot, spec, hoverT);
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
    const bw = Math.max(1, view.plotWidth / Math.max(1, span / barStep(spec.bars)) - 1);
    for (const b of spec.bars) {
      if (b.t < view.t0 - span * .02 || b.t > view.t1 + span * .02) continue;
      g.fillStyle = spec.barTone === 'grey' ? (b.v >= 0 ? PALETTE.muted : PALETTE.faint) : b.v >= 0 ? PALETTE.buy : PALETTE.sell;
      const yv = banded ? by(b.v) : y(b.v);
      g.fillRect(x(b.t) - bw / 2, Math.min(yv, barZeroY), bw, Math.max(1, Math.abs(yv - barZeroY)));
    }
  }
  spec.series.forEach((s, i) => {
    for (const seg of segments(s.points)) {
      if (i === 0 && spec.fill === 'signed' && seg.length > 1) fillSegment(g, seg, x, y, zeroY, left, right, top, bottom);
      g.strokeStyle = i === 0 ? PALETTE.text : PALETTE.muted;
      g.lineWidth = 1.25;
      g.setLineDash(s.dash ?? []);
      g.beginPath();
      seg.forEach((p, j) => (j ? g.lineTo(x(p.t), y(p.v)) : g.moveTo(x(p.t), y(p.v))));
      g.stroke();
      g.setLineDash([]);
    }
  });
  g.restore();

  // gutter: scale ticks and the latest value
  g.font = `400 10px ${FONT_NUM}`;
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  const step = niceStep((hi - lo) / 3);
  const lastV = valueAt(spec.series[0], null);
  const tagY = lastV === null ? null : Math.min(lineBottom - 8, Math.max(top + 8, y(lastV)));
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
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
  const placed: number[] = []; // label rows already used, so close lines keep readable labels
  spec.series.forEach(s => {
    const end = [...s.points].reverse().find(p => p);
    if (!s.label || !end) return;
    const want = Math.min(lineBottom - 6, Math.max(top + 6, y(end.v) - 9));
    const row = [0, 11, -11, 22, -22].map(d => want + d)
      .find(c => c >= top + 6 && c <= lineBottom - 6 && placed.every(p => Math.abs(p - c) >= 11)) ?? want;
    placed.push(row);
    g.fillStyle = PALETTE.muted;
    g.textAlign = 'right';
    g.fillText(s.label, Math.min(right - 4, x(end.t) - 4), row);
    g.textAlign = 'left';
  });
  drawHover(g, x, h, view, hoverT);
}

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

function setTitle(slot: PaneSlot, spec: PaneSpec, hoverT: number | null) {
  const value = valueAt(spec.series[0], hoverT);
  const head = `${spec.title}${spec.note ? ` · ${spec.note}` : ''}`;
  const tail = value === null ? '' : spec.format(value);
  const key = `${head}\u0000${tail}`;
  if (slot.title.dataset.key === key) return;
  slot.title.dataset.key = key;
  slot.title.textContent = head;
  if (tail) {
    const span = document.createElement('span');
    span.className = 'pane-value';
    span.textContent = ` ${tail}`;
    slot.title.append(span);
  }
}
