// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { scaled } from '../src/ui/panes/cvdPanes';
import { drawPane, spreadTags, type PaneSpec } from '../src/ui/panes/pane';
import { PALETTE } from '../src/ui/map/palette';

const T0 = 1_796_755_800_000;
const view = { t0: T0, t1: T0 + 4000, plotLeft: 0, plotWidth: 400 } as never;
const signed = (v: number) => `${v >= 0 ? '+' : '−'}$${Math.abs(v)}`;
const pts = (...vs: number[]) => vs.map((v, i) => ({ t: T0 + i * 1000, v }));

function slot() {
  const texts: string[] = [];
  const textArgs: Array<[string, number, number | undefined]> = [];
  const fills: string[] = [];
  const el = document.createElement('section');
  el.getBoundingClientRect = () => ({ width: 460, height: 120, left: 0, top: 0, right: 460, bottom: 120, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const canvas = document.createElement('canvas');
  let fill = '';
  const g: any = new Proxy({}, {
    get: (_t, k) => {
      if (k === 'measureText') return (s: string) => ({ width: 6 * s.length });
      if (k === 'fillText') return (s: string, x: number, _y: number, max?: number) => { texts.push(s); textArgs.push([s, x, max]); };
      if (k === 'fillRect') return () => { fills.push(fill); };
      return () => {};
    },
    set: (_t, k, v) => { if (k === 'fillStyle') fill = String(v); return true; },
  });
  canvas.getContext = (() => g) as never;
  const title = document.createElement('div');
  el.append(canvas, title);
  return { slot: { el, canvas, title }, texts, fills, textArgs };
}

const spec = (perp: number[], spot: number[]): PaneSpec => ({
  title: 'CVD · spot vs perp', format: signed, zero: true, legend: true, ticks: false, seriesTags: true, includeZero: true,
  series: [
    { label: 'Perp', color: PALETTE.text, ...scaled(pts(...perp)), step: 1000 },
    { label: 'Spot', color: PALETTE.spot, ...scaled(pts(...spot)), step: 1000 },
  ],
});

describe('combined CVD scaling', () => {
  it('each series is divided by its own largest |value|: within [-1, 1], the largest at +-1', () => {
    const perp = scaled(pts(0, -30_000_000, 10_000_000, 5_000_000));
    const spot = scaled(pts(0, 2_000_000, 3_000_000, -1_000_000));
    for (const s of [perp, spot]) {
      const vs = s.points.map(p => p!.v);
      expect(Math.max(...vs.map(Math.abs))).toBe(1);
      expect(vs.every(v => v >= -1 && v <= 1)).toBe(true);
    }
    expect(perp.points[1]!.v).toBe(-1);
    expect(spot.points[2]!.v).toBe(1);
    expect(perp.real[1]!.v).toBe(-30_000_000); // the dollars stay available
  });
  it('keeps breaks, and a flat series stays at 0 without dividing by zero', () => {
    const s = scaled([{ t: 1, v: 0 }, null, { t: 3, v: 0 }]);
    expect(s.points).toEqual([{ t: 1, v: 0 }, null, { t: 3, v: 0 }]);
    const { slot: sl } = slot();
    expect(() => drawPane(sl, view, spec([0, 0, 0, 0], [0, 5, -10, 2]), null)).not.toThrow();
  });
});

describe('combined CVD scale fit', () => {
  it('the divisor uses only points inside the view', () => {
    const s = scaled(pts(-900, -100, -50, 0), T0 + 1000, T0 + 3000);
    expect(s.points[1]!.v).toBe(-1);
    expect(s.points[2]!.v).toBe(-0.5);
    expect(s.points[0]!.v).toBe(-9); // the neighbour is still drawn, clipped by the plot
  });
});

describe('combined CVD pane text', () => {
  it('a long value tag keeps its natural width inside the narrowest gutter (69 px)', () => {
    const { slot: sl, textArgs } = slot();
    sl.el.getBoundingClientRect = () => ({ width: 400 + 69, height: 120, left: 0, top: 0, right: 469, bottom: 120, x: 0, y: 0, toJSON() {} }) as DOMRect;
    drawPane(sl, view, { ...spec([0, -50, -123], [0, 1, 2]), format: () => '−$123.4M' }, null);
    const [text, x, max] = textArgs.find(a => a[0] === '−$123.4M')!;
    expect(max).toBeUndefined(); // no maxWidth: canvas would squeeze the glyphs
    expect(x + 6 * text.length).toBeLessThanOrEqual(400 + 69);
  });
  it('legend and gutter tags show real dollars with a swatch per series colour', () => {
    const { slot: sl, texts, fills } = slot();
    drawPane(sl, view, spec([0, -20, -30, -10], [0, 1, 2, 3]), null);
    expect(sl.title.textContent).toContain('Perp −$10');
    expect(sl.title.textContent).toContain('Spot +$3');
    expect([...texts].sort()).toEqual(['+$3', '−$10']); // the scaled numbers (-0.33, 1) never reach the gutter
    expect(fills).toEqual(expect.arrayContaining([PALETTE.text, PALETTE.spot]));
    drawPane(sl, view, spec([0, -20, -30, -10], [0, 1, 2, 3]), T0 + 1000);
    expect(sl.title.textContent).toContain('Perp −$20');
    expect(sl.title.textContent).toContain('Spot +$1');
  });
  it('the head is its own span and the legend entries follow it', () => {
    const { slot: sl } = slot();
    drawPane(sl, view, spec([0, -20, -30, -10], [0, 1, 2, 3]), null);
    const kids = [...sl.title.children].map(k => k.className);
    expect(kids).toEqual(['pane-head', 'pane-key', 'pane-key']);
    expect(sl.title.children[0]!.textContent).toBe('CVD · spot vs perp');
    expect(sl.title.children[1]!.textContent).toContain('Perp');
  });
  it('sets the title tooltip', () => {
    const { slot: sl } = slot();
    drawPane(sl, view, { ...spec([0, 1], [0, 1]), hint: 'tip' }, null);
    expect(sl.title.title).toBe('tip');
  });
});

describe('spreadTags', () => {
  it('keeps tags apart, in order and inside the bounds', () => {
    const out = spreadTags([{ y: 50 }, { y: 52 }], 10, 100);
    expect(out[1]!.y - out[0]!.y).toBeGreaterThanOrEqual(16);
    const low = spreadTags([{ y: 99 }, { y: 100 }], 10, 100);
    expect(low[1]!.y).toBeLessThanOrEqual(100);
    expect(low[1]!.y - low[0]!.y).toBeGreaterThanOrEqual(16);
    expect(spreadTags([{ y: 20 }, { y: 80 }], 10, 100).map(t => t.y)).toEqual([20, 80]);
  });
});
