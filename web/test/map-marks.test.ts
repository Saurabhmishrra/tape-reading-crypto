// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer, type GradedLevel } from '../src/ui/map/renderer';
import { PrintLayer } from '../src/ui/map/printLayer';
import { PALETTE } from '../src/ui/map/palette';
import { setHover } from '../src/ui/crosshair';
import { sweepStep } from '../src/engine/sweeps';
import type { Sweep } from '../src/engine/sweeps';
import type { Grade } from '../src/grade/gradeFor';

const T0 = 1_000_000_000;
const VIEW = { t0: T0, t1: T0 + 600_000, p0: 90, p1: 110 };
const PLOT_W = 800 - 69, PLOT_H = 400 - 4;
const xOf = (t: number) => ((t - VIEW.t0) / (VIEW.t1 - VIEW.t0)) * PLOT_W;
const yOf = (p: number) => ((VIEW.p1 - p) / (VIEW.p1 - VIEW.p0)) * PLOT_H;

const sweep = (over: Partial<Sweep> = {}): Sweep => ({
  t: T0 + 300_000, side: 'buy', usd: 300_000, venues: ['binance', 'okx'] as never, pxFrom: 99, pxTo: 101, prints: 5, ...over,
});
const grade = (state: Grade['state']): Grade => ({ state, d: state === 'holds' ? 0.2 : state === 'breaks' ? -0.3 : 0, n: 50, source: 'live' });
const level = (id: string, price: number, over: Partial<GradedLevel> = {}): GradedLevel => ({
  id, coin: 'BTC', type: 'pivot', scope: null, side: 'support', price, lo: price, hi: price, far: null, usd: 0, name: id,
  source: 'hyperliquid', grade: grade('random'), ...over,
} as GradedLevel);

interface Tri { fill: string; verts: Array<[number, number]> }

describe('sweep marks and merged level tags', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  let dotArcs = 0;
  let tris: Tri[] = [];
  let texts: string[] = [];
  let bars: string[] = [];

  beforeEach(() => {
    frames = []; tris = []; texts = []; bars = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    let fillStyle = '';
    let path: Array<[number, number]> = [];
    let arcs = 0;
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return (s: string) => ({ width: s.length * 6 });
        if (k === 'fillText') return (s: string) => { texts.push(s); };
        if (k === 'beginPath') return () => { path = []; arcs = 0; };
        if (k === 'moveTo' || k === 'lineTo') return (x: number, y: number) => { path.push([x, y]); };
        if (k === 'arc') return () => { arcs++; dotArcs++; };
        if (k === 'fillRect') return (x: number, _y: number, w: number) => { if (w === 2) bars.push(fillStyle); };
        if (k === 'fill') return () => { if (path.length === 3 && !arcs) tris.push({ fill: fillStyle, verts: [...path] }); };
        return fn;
      },
      set: (_t, k, v) => { if (k === 'fillStyle') fillStyle = String(v); return true; },
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; setHover(null); });

  function mount() {
    const root = document.createElement('section');
    root.className = 'map';
    const canvas = document.createElement('canvas');
    root.append(canvas);
    document.body.append(root);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    canvas.setPointerCapture = () => {};
    canvas.releasePointerCapture = () => {};
    const map = new MapRenderer(canvas, 'live');
    map.setView(VIEW);
    flush();
    const ptr = (x: number, y: number) =>
      canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, button: 0, pointerId: 1 }));
    return { map, ptr };
  }
  const draw = (map: MapRenderer) => { tris = []; texts = []; bars = []; map.setView(VIEW); flush(); };
  const centre = (t: Tri) => [t.verts.reduce((s, v) => s + v[0], 0) / 3, t.verts.reduce((s, v) => s + v[1], 0) / 3] as const;
  const height = (t: Tri) => Math.max(...t.verts.map(v => v[1])) - Math.min(...t.verts.map(v => v[1]));

  it('bounds the trade raster and skips it for sparse or oversized views', () => {
    expect(PrintLayer.fits(50, { w: 800, h: 400 }, 1)).toBe(false);
    expect(PrintLayer.fits(5000, { w: 800, h: 400 }, 2)).toBe(true);
    expect(PrintLayer.fits(5000, { w: 2000, h: 1000 }, 2)).toBe(false);
  });

  it('clips both time edges when panning through out-of-order prints without rebuilding the interior', () => {
    const { map } = mount();
    const print = { venue: 'binance_perp', coin: 'BTC', px: 100, side: 'buy', usd: 300_000 } as const;
    const inside = Array.from({ length: 512 }, () => ({ ...print, t: T0 + 300_000 }));
    map.addPrints([...inside, ...[VIEW.t1 + 500, T0, T0 - 500, VIEW.t1].map(t => ({ ...print, t }))]);
    flush();
    dotArcs = 0;
    map.setView({ ...VIEW, t0: T0 + 1000, t1: VIEW.t1 + 1000 });
    flush();
    // Both left prints are now outside and both right prints are in the cached interior.
    expect(dotArcs).toBe(0);
    map.setView(VIEW);
    flush();
    // Exactly the prints at the two inclusive boundaries are drawn in the narrow edge clips.
    expect(dotArcs).toBe(4);
  });

  it('reuses dense dots, appends late prints and invalidates for zoom, reset and layer changes', () => {
    const { map, ptr } = mount();
    dotArcs = 0;
    const print = { venue: 'binance_perp', coin: 'BTC', t: T0 + 300_000, px: 100, side: 'buy', usd: 400_000 } as const;
    map.addPrints(Array.from({ length: 512 }, (_, i) => ({ ...print, t: print.t + i })));
    flush();
    expect(dotArcs).toBe(1024);
    dotArcs = 0;
    ptr(180, 80);
    flush();
    map.setView({ ...VIEW, t0: T0 + 1000, t1: VIEW.t1 + 1000 });
    flush();
    expect(dotArcs).toBe(0);
    map.addPrints([{ ...print, t: print.t - 1000 }]);
    flush();
    expect(dotArcs).toBe(2);
    dotArcs = 0;
    map.setView({ ...VIEW, p1: 120 });
    flush();
    expect(dotArcs).toBe(1026);
    dotArcs = 0;
    map.setLayer('trades', false);
    flush();
    map.addPrints([print]);
    flush();
    expect(dotArcs).toBe(0);
    map.setLayer('trades', true);
    flush();
    expect(dotArcs).toBe(1028);
    dotArcs = 0;
    map.resetDepth();
    map.addPrints([print]);
    flush();
    expect(dotArcs).toBe(2);
  });

  it('sizes marks in three steps from the coin sweep threshold', () => {
    expect([sweepStep('BTC', 499_999), sweepStep('BTC', 500_000), sweepStep('BTC', 1_999_999), sweepStep('BTC', 2_000_000)]).toEqual([0, 1, 1, 2]);
    expect(sweepStep('ETH', 199_999)).toBe(0);
    expect(sweepStep('ETH', 800_000)).toBe(2);
    expect(sweepStep('SOL', 99_999)).toBe(0);
    expect(sweepStep('SOL', 400_000)).toBe(2);
  });

  it('each sweep draws a triangle at its time and end price, green up for buys and red down for sells', () => {
    const { map } = mount();
    map.setSweeps([sweep(), sweep({ t: T0 + 100_000, side: 'sell', pxFrom: 105, pxTo: 95 })], 'BTC');
    draw(map);
    const buy = tris.find(t => t.fill === PALETTE.buy)!, sell = tris.find(t => t.fill === PALETTE.sell)!;
    expect(buy).toBeTruthy();
    expect(sell).toBeTruthy();
    const [bx, by] = centre(buy), [sx, sy] = centre(sell);
    expect(bx).toBeCloseTo(xOf(T0 + 300_000), 0);
    expect(sx).toBeCloseTo(xOf(T0 + 100_000), 0);
    expect(Math.abs(by - yOf(101))).toBeLessThan(4);
    expect(Math.abs(sy - yOf(95))).toBeLessThan(4);
    const apex = (t: Tri) => [...t.verts].sort((a, b) => a[1] - b[1]);
    expect(apex(buy)[0]![0]).toBeCloseTo(bx, 0); // the single top vertex is centred: points up
    expect(apex(sell)[2]![0]).toBeCloseTo(sx, 0); // the single bottom vertex is centred: points down
    expect(apex(buy)[1]![1]).toBeGreaterThan(apex(buy)[0]![1]);
  });

  it('bigger sweeps draw bigger triangles', () => {
    const { map } = mount();
    map.setSweeps([sweep({ usd: 300_000 }), sweep({ t: T0 + 200_000, usd: 1_000_000 }), sweep({ t: T0 + 400_000, usd: 5_000_000 })], 'BTC');
    draw(map);
    const sizes = tris.map(height);
    expect(new Set(sizes).size).toBe(3);
    expect(sizes[0]!).toBeLessThan(sizes[1]!);
    expect(sizes[1]!).toBeLessThan(sizes[2]!);
  });

  it('overlapping marks draw the larger USD on top', () => {
    const { map } = mount();
    map.setSweeps([sweep({ usd: 5_000_000, side: 'sell' }), sweep({ usd: 300_000, side: 'buy' })], 'BTC');
    draw(map);
    expect(tris.map(t => t.fill)).toEqual([PALETTE.buy, PALETTE.sell]); // small first, big last
  });

  it('hovering within 8 px shows the event text from noteFor and replaces the plain tooltip', () => {
    const { map, ptr } = mount();
    const s = sweep();
    map.setSweeps([s], 'BTC');
    flush();
    ptr(xOf(s.t) + 6, yOf(s.pxTo));
    draw(map);
    expect(texts.some(t => t.startsWith('Buy sweep across 2 venues'))).toBe(true);
    expect(texts).not.toContain('Resting');
    ptr(xOf(s.t) + 40, yOf(s.pxTo));
    draw(map);
    expect(texts.some(t => t.startsWith('Buy sweep'))).toBe(false);
    expect(texts).toContain('Resting');
  });

  it('the Sweeps toggle hides them', () => {
    const { map, ptr } = mount();
    const s = sweep();
    map.setSweeps([s], 'BTC');
    map.setLayer('sweeps', false);
    ptr(xOf(s.t), yOf(s.pxTo));
    draw(map);
    expect(tris).toEqual([]);
    expect(texts.some(t => t.startsWith('Buy sweep'))).toBe(false);
    map.setLayer('sweeps', true);
    draw(map);
    expect(tris.length).toBe(1);
  });

  it('sweeps from the previous coin are not drawn after a reset', () => {
    const { map } = mount();
    map.setSweeps([sweep()], 'BTC');
    map.reset(1);
    map.setView(VIEW);
    draw(map);
    expect(tris).toEqual([]);
  });

  it('level tags that would overlap merge into one tag at their middle price, two names then +N', () => {
    const { map } = mount();
    // 100 → y 198; 100.2 and 100.4 are 4 and 8 px higher: crowded. 95 is far away.
    map.setLevels([level('Round', 100), level('daily P', 100.2), level('daily TC', 100.4), level('Far', 95)]);
    draw(map);
    expect(texts).toContain('daily TC · daily P +1');
    expect(texts).toContain('Far');
    expect(texts).not.toContain('Round');
  });

  it('two crowded tags show both names and no +N', () => {
    const { map } = mount();
    map.setLevels([level('Round', 100), level('daily P', 100.2)]);
    draw(map);
    expect(texts).toContain('daily P · Round');
  });

  it('the merged tag takes the strongest grade style: holds, breaks, random, collecting', () => {
    const { map } = mount();
    const bar = (states: Grade['state'][]) => {
      map.setLevels(states.map((s, i) => level(`L${i}`, 100 + i * 0.1, { grade: grade(s) })));
      draw(map);
      return bars.at(-1);
    };
    expect(bar(['collecting', 'random', 'breaks', 'holds'])).toBe(PALETTE.holds);
    expect(bar(['collecting', 'random', 'breaks'])).toBe(PALETTE.breaks);
    expect(bar(['collecting', 'random'])).toBe(PALETTE.random);
    expect(bar(['collecting', 'collecting'])).toBe(PALETTE.collecting);
  });

  it('hovering a merged tag lists every level with its price', () => {
    const { map, ptr } = mount();
    map.setLevels([level('Round', 100), level('daily P', 100.2), level('daily TC', 100.4)]);
    flush();
    ptr(PLOT_W - 30, yOf(100.2));
    draw(map);
    for (const name of ['Round', 'daily P', 'daily TC']) expect(texts).toContain(name);
    expect(texts.filter(t => /^100\.\d/.test(t) || t === '100').length).toBeGreaterThanOrEqual(3);
  });

  it('hides the merged-tag list when Levels is turned off or the map resets', () => {
    const { map, ptr } = mount();
    const crowded = [level('Round', 100), level('daily P', 100.2), level('daily TC', 100.4)];
    map.setLevels(crowded);
    flush();
    ptr(PLOT_W - 30, yOf(100.2));
    draw(map);
    expect(texts).toContain('daily TC');
    map.setLayer('levels', false);
    draw(map);
    expect(texts).not.toContain('daily TC');
    map.setLayer('levels', true);
    draw(map);
    expect(texts).toContain('daily TC');
    map.reset(1);
    map.setView(VIEW);
    draw(map);
    expect(texts).not.toContain('daily TC');
  });

  it('a lone tag is never moved off its price', () => {
    const { map } = mount();
    map.setLevels([level('A', 100), level('B', 98.5)]);
    draw(map);
    expect(texts).toContain('A');
    expect(texts).toContain('B');
  });
});
