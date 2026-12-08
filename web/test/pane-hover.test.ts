// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { PositioningData } from '../src/data/positioning';
import { buildLsSpec, buildOiSpec } from '../src/ui/panes/positioningPanes';
import { drawPane, valueAt, type PaneSeries, type PaneSpec } from '../src/ui/panes/pane';

const STEP = 300_000;
const T0 = 1796755800000;
const view = (t0 = T0, t1 = T0 + 4 * STEP) => ({ t0, t1, plotLeft: 0, plotWidth: 400 }) as never;

interface Calls { texts: string[]; rects: Array<[number, number, number, number]>; dashes: number[][] }
/** A slot whose canvas records the text drawn on it and every filled rectangle. */
function slot(): { slot: { el: HTMLElement; canvas: HTMLCanvasElement; title: HTMLElement }; calls: Calls } {
  const calls: Calls = { texts: [], rects: [], dashes: [] };
  const el = document.createElement('section');
  el.getBoundingClientRect = () => ({ width: 460, height: 70, left: 0, top: 0, right: 460, bottom: 70, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const canvas = document.createElement('canvas');
  const g: any = new Proxy({}, {
    get: (_t, k) => {
      if (k === 'measureText') return () => ({ width: 10 });
      if (k === 'fillText') return (s: string) => { calls.texts.push(s); };
      if (k === 'fillRect') return (x: number, y: number, w: number, h: number) => { calls.rects.push([x, y, w, h]); };
      if (k === 'setLineDash') return (d: number[]) => { calls.dashes.push(d); };
      return () => {};
    },
    set: () => true,
  });
  canvas.getContext = (() => g) as never;
  const title = document.createElement('div');
  el.append(canvas, title);
  return { slot: { el, canvas, title }, calls };
}

const pts = (...v: number[]) => v.map((x, i) => ({ t: T0 + i * STEP, v: x }));

describe('valueAt', () => {
  it('a snapshot series reads the last point at or before t, not the next one', () => {
    const s: PaneSeries = { snapshot: true, points: pts(1, 2, 3) };
    expect(valueAt(s, T0 + 1)).toBe(1);
    expect(valueAt(s, T0 + STEP)).toBe(2);
    expect(valueAt(s, T0 + STEP + 1)).toBe(2);
    expect(valueAt(s, T0 - 1)).toBeNull(); // before the first sample
    expect(valueAt(s, T0 + 9 * STEP)).toBe(3); // past the end: the latest
    expect(valueAt(s, null)).toBe(3);
  });
  it('a bucket series reads the bucket holding t, and nothing before the data or inside a gap', () => {
    const B = 5000;
    const at = (n: number) => ({ t: T0 + n * B, v: n });
    // buckets end at 1..3, a break, then 10..11
    const s: PaneSeries = { step: B, points: [at(1), at(2), at(3), null, at(10), at(11)] };
    expect(valueAt(s, T0 + 1.5 * B)).toBe(2);
    expect(valueAt(s, T0 + 3 * B)).toBe(3);
    expect(valueAt(s, T0 - 3 * B)).toBeNull(); // before the data starts
    expect(valueAt(s, T0 + 6 * B)).toBeNull(); // inside the gap
    expect(valueAt(s, T0 + 9.5 * B)).toBe(10); // inside the first bucket after it
    expect(valueAt(s, T0 + 50 * B)).toBe(11); // past the end: the latest
    expect(valueAt(s, null)).toBe(11);
  });
});

describe('open interest hover', () => {
  const data = (): PositioningData => ({
    oi: {
      binance: [100, 110, 105].map((x, i) => ({ t: T0 + i * STEP, usd: x * 1e6 })),
      bybit: [50, 55, 60].map((x, i) => ({ t: T0 + i * STEP, usd: x * 1e6 })),
    },
    ls: { binanceAccounts: [], binanceTop: [], bybitAccounts: [] },
  });
  it('shows the total and that 5-minute bar\'s change at the hover time', () => {
    const spec = buildOiSpec(data());
    const { slot: s } = slot();
    drawPane(s, view(), spec, T0 + STEP + 1000);
    expect(s.title.textContent).toContain('$165.0M');
    expect(s.title.textContent).toContain('+$15.0M');
    const text = (t: number | null) => spec.hoverText!(t);
    expect(text(T0 + 2 * STEP + 5)).toContain('$165.0M');
    expect(text(T0 + 2 * STEP + 5)).toContain('$0');
    expect(text(null)).toContain('$165.0M');
    expect(text(T0 - STEP)).toBe(''); // before the data
  });
  it('a negative change reads with a minus sign', () => {
    const d = data();
    d.oi.binance = [100, 90].map((x, i) => ({ t: T0 + i * STEP, usd: x * 1e6 })).concat([{ t: T0 + 2 * STEP, usd: 90e6 }]);
    expect(buildOiSpec(d).hoverText!(T0 + STEP)).toMatch(/−\$\d/);
  });
});

describe('long vs short legend', () => {
  const ls = (...v: number[]) => v.map((long, i) => ({ t: T0 + i * STEP, long }));
  const data = (over: Partial<PositioningData['ls']> = {}): PositioningData => ({
    oi: { binance: [], bybit: [] },
    ls: { binanceAccounts: ls(.7, .71, .72), binanceTop: ls(.6, .62, .64), bybitAccounts: ls(.69, .68, .66), ...over },
  });

  it('puts all three names with their latest share in the title, and draws no in-plot labels', () => {
    const { slot: s, calls } = slot();
    drawPane(s, view(), buildLsSpec(data()), null);
    const text = s.title.textContent!;
    for (const [name, v] of [['Binance accounts', '72%'], ['Binance top traders', '64%'], ['Bybit accounts', '66%']]) {
      expect(text).toContain(name);
      expect(text).toContain(v);
    }
    expect(calls.texts.some(t => /Binance|Bybit/.test(t))).toBe(false);
  });
  it('each entry carries a line sample in its series dash pattern', () => {
    const { slot: s } = slot();
    drawPane(s, view(), buildLsSpec(data()), null);
    const lines = [...s.title.querySelectorAll('svg line')].map(l => l.getAttribute('stroke-dasharray'));
    expect(lines).toEqual([null, '4 3', '1 3']);
  });
  it('on hover the entries show the values at the hover time', () => {
    const { slot: s } = slot();
    drawPane(s, view(), buildLsSpec(data()), T0 + STEP + 1000);
    const text = s.title.textContent!;
    expect(text).toContain('71%');
    expect(text).toContain('62%');
    expect(text).toContain('68%');
    expect(text).not.toContain('72%');
  });
  it('a venue that is unreachable is named in its entry, in a muted tone, while the others keep their values', () => {
    const { slot: s } = slot();
    drawPane(s, view(), buildLsSpec(data({ binanceAccounts: 'unreachable', binanceTop: 'unreachable' })), T0 + STEP);
    const keys = [...s.title.querySelectorAll('.pane-key')];
    expect(keys.map(k => k.classList.contains('missing'))).toEqual([true, true, false]);
    expect(keys[0]!.textContent).toContain('Binance accounts');
    expect(keys[0]!.textContent).toContain('unreachable');
    expect(keys[2]!.textContent).toContain('68%'); // Bybit still answers at the hover time
  });
});

describe('open interest bars', () => {
  it('leave a 2 px gap between bars and give every non-zero bar at least 1 px of height', () => {
    const spec: PaneSpec = {
      title: 'x', format: v => String(v), series: [{ points: pts(10, 11, 12, 13, 14) }],
      bars: [{ t: T0 + STEP, v: 1e-6 }, { t: T0 + 2 * STEP, v: 5 }, { t: T0 + 3 * STEP, v: 0 }, { t: T0 + 4 * STEP, v: -3 }],
      barBand: .35, barTone: 'grey',
    };
    const { slot: s, calls } = slot();
    drawPane(s, view(), spec, null);
    // bars are the filled rectangles that are not the full-pane background
    const bars = calls.rects.filter(r => r[2] < 400 && r[0] < 400 && r[3] > 0);
    expect(bars.length).toBe(3); // the zero bar draws nothing
    for (const r of bars) expect(r[3]).toBeGreaterThanOrEqual(1);
    const sorted = [...bars].sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i]![0] - (sorted[i - 1]![0] + sorted[i - 1]![2]);
      expect(gap).toBeGreaterThanOrEqual(2 - 1e-6);
    }
  });
});

describe('a view holding no data', () => {
  const before = () => view(T0 - 20 * STEP, T0 - 10 * STEP); // wholly before the first sample
  const values = (el: HTMLElement) => [...el.querySelectorAll('.pane-value')].map(v => v.textContent);

  it('CVD-style title shows no value, keeps its text, and draws no latest-value tag', () => {
    const spec: PaneSpec = { title: 'Perp CVD since 01:13', format: v => `+$${v}`, zero: true, series: [{ step: 5000, points: pts(0, 1, 2) }] };
    const { slot: s, calls } = slot();
    drawPane(s, before(), spec, null);
    expect(s.title.textContent).toBe('Perp CVD since 01:13');
    expect(values(s.title)).toEqual([]);
    expect(calls.texts).toEqual([]); // no scale ticks and no latest tag in the gutter
    drawPane(s, before(), spec, T0 - 15 * STEP); // hovering the empty window too
    expect(values(s.title)).toEqual([]);
  });
  it('open interest and long vs short show no values either', () => {
    const oi = buildOiSpec({
      oi: { binance: [100, 110].map((x, i) => ({ t: T0 + i * STEP, usd: x * 1e6 })), bybit: 'unlisted' },
      ls: { binanceAccounts: [], binanceTop: [], bybitAccounts: [] },
    });
    const a = slot();
    drawPane(a.slot, before(), oi, null);
    expect(values(a.slot.title)).toEqual([]);
    const ls = buildLsSpec({
      oi: { binance: [], bybit: [] },
      ls: { binanceAccounts: [{ t: T0, long: .7 }], binanceTop: [{ t: T0, long: .6 }], bybitAccounts: [{ t: T0, long: .65 }] },
    });
    const b = slot();
    drawPane(b.slot, before(), ls, null);
    expect(b.slot.title.textContent).toContain('Binance accounts');
    expect(values(b.slot.title)).toEqual([]);
  });
});
