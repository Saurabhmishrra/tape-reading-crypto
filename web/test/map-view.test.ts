// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer, type GradedLevel, type View } from '../src/ui/map/renderer';

const ctxStub = (measure = (_label: string) => 10, strokeRect = (..._args: number[]) => {}): CanvasRenderingContext2D => {
  const fn: any = new Proxy(function () {}, {
    get: (_t, k) => {
      if (k === 'measureText') return (label: string) => ({ width: measure(label) });
      if (k === 'strokeRect') return strokeRect;
      return fn;
    },
    apply: () => fn,
  });
  return fn;
};

describe('map:view', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    HTMLCanvasElement.prototype.getContext = (() => ctxStub()) as never;
  });
  afterEach(() => vi.unstubAllGlobals());

  function mount() {
    const root = document.createElement('section');
    root.className = 'map';
    const canvas = document.createElement('canvas');
    root.append(canvas);
    document.body.append(root);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    const seen: Array<{ t0: number; t1: number; plotLeft: number; plotWidth: number }> = [];
    window.addEventListener('map:view', e => seen.push((e as CustomEvent).detail));
    return { canvas, map, seen };
  }
  const candle = { t: 1_000_000_000, o: 100, h: 101, l: 99, c: 100, v: 1 };

  it('fires on a range change with the new t0 and t1', () => {
    const { map, seen } = mount();
    map.setCandles([candle as never]);
    flush();
    const first = seen.at(-1)!;
    expect(first.t1).toBe(candle.t + 60_000);
    expect(first.t1 - first.t0).toBe(5 * 60_000);
    map.setTimeWindow(15 * 60_000);
    flush();
    const last = seen.at(-1)!;
    expect(last.t1).toBe(candle.t + 60_000);
    expect(last.t0).toBe(candle.t + 60_000 - 15 * 60_000);
  });

  it('reports the plot in CSS pixels relative to the map root, axis excluded', () => {
    const { map, seen } = mount();
    map.setCandles([candle as never]);
    flush();
    expect(seen.at(-1)!.plotLeft).toBe(0);
    expect(seen.at(-1)!.plotWidth).toBe(800 - 69);
  });

  it('opens the view from the grader snapshot before candles or books arrive', () => {
    const { map, seen } = mount();
    const before = Date.now();
    map.setLevels([], 47_500);
    flush();
    expect(seen.at(-1)!.t1).toBeGreaterThanOrEqual(before);
    expect(seen.at(-1)!.t1 - seen.at(-1)!.t0).toBe(5 * 60_000);
  });

  it('gives small-priced markets room for the full price label', () => {
    HTMLCanvasElement.prototype.getContext = (() => ctxStub(label => label.length * 7)) as never;
    const { canvas, map, seen } = mount();
    map.setView({ t0: candle.t, t1: candle.t + 60_000, p0: .00000360, p1: .00000372 });
    map.setPrice(.000003651);
    flush();
    const width = seen.at(-1)!.plotWidth;
    expect(800 - width).toBeGreaterThanOrEqual('0.000003651'.length * 7 + 16);
    expect(canvas.parentElement!.style.getPropertyValue('--map-axis-size')).toBe(`${800 - width}px`);
  });

  it('draws the active candle inside the chart before its midpoint', () => {
    const rectangles: number[][] = [];
    HTMLCanvasElement.prototype.getContext = (() => ctxStub(undefined, (...args) => rectangles.push(args))) as never;
    const { map, seen } = mount();
    const last = { ...candle, t: candle.t + 180_000 };
    map.setView({ t0: candle.t, t1: last.t + 3000, p0: 98, p1: 102 });
    map.setCandles([candle, last]);
    flush();
    expect(rectangles).toHaveLength(2);
    const [x, , w] = rectangles[1]!;
    expect(x! + w!).toBeLessThan(seen.at(-1)!.plotWidth);
  });

  it('keeps visible wicks and the latest price inside the live fit', () => {
    const { map } = mount();
    const view = () => (map as unknown as { view: View }).view;
    map.setCandles([candle, { ...candle, t: candle.t + 60_000 }]);
    map.setPrice(113);
    expect(view().p0).toBeLessThan(candle.l);
    expect(view().p1).toBeGreaterThan(113);
    map.setCandles([candle, { ...candle, t: candle.t + 60_000, l: 89 }]);
    expect(view().p0).toBeLessThan(89);
    expect(view().p1).toBeGreaterThan(113);
  });

  it('fits the closest published levels on either side without zooming out to distant levels', () => {
    const { map } = mount();
    const view = () => (map as unknown as { view: View }).view;
    const level = (price: number): GradedLevel => ({ id: String(price), type: 'pivot', scope: null, coin: 'BTC',
      price, lo: price, hi: price, side: price < 47_635 ? 'support' : 'resistance', source: 'hyperliquid',
      name: 'daily P', far: null, usd: null, grade: { state: 'random', d: 0, n: 100, source: 'ref' } });
    map.setLevels([], 47_635);
    expect(view().p0).toBeGreaterThan(47_379);
    expect(view().p1).toBeLessThan(48_000);
    map.setLevels([level(47_379), level(48_000), level(45_000), level(49_000)], 47_635);
    expect(view().p0).toBeLessThan(47_379);
    expect(view().p0).toBeGreaterThan(47_300);
    expect(view().p1).toBeGreaterThan(48_000);
    expect(view().p1).toBeLessThan(48_100);
    map.setLayer('levels', false);
    expect(view().p1).toBeLessThan(48_000);
  });

  it('resets the market bin and respects manual price zoom until recentering', () => {
    const { canvas, map } = mount();
    const view = () => (map as unknown as { view: View }).view;
    map.reset(1e-9);
    const price = .000003651;
    map.setLevels([], price);
    const zoom = Object.assign(new Event('wheel', { cancelable: true }),
      { clientX: 400, clientY: 200, deltaY: -100, shiftKey: true });
    canvas.dispatchEvent(zoom);
    const manual = { ...view() };
    expect(manual.p1 - manual.p0).toBeLessThan(price * .01);
    map.setPrice(price * 1.08);
    expect(view()).toEqual(manual);
    map.goLive(true);
    expect(view().p1).toBeGreaterThan(price * 1.08);
  });

  it('fires at most once per frame, and not when nothing moved', () => {
    const { map, seen } = mount();
    map.setCandles([candle as never]);
    map.setTimeWindow(15 * 60_000);
    map.setTimeWindow(30 * 60_000);
    flush();
    expect(seen.length).toBe(1);
    flush();
    const n = seen.length;
    map.setLevels([]);
    flush();
    expect(seen.length).toBe(n);
  });
});

describe('map:hole-fill (R35)', () => {
  let frames: Array<() => void> = [];
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    HTMLCanvasElement.prototype.getContext = (() => ctxStub()) as never;
  });
  afterEach(() => vi.unstubAllGlobals());

  const T = 1_000_000_000;
  const col = (t: number) => ({ t, p0: 100, bin: 1, bids: new Float32Array(4).fill(5), asks: new Float32Array(4).fill(5) }) as never;
  function mk() {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    return { map, cols: () => (map as any).cols as Array<{ t: number } | undefined>, t0: () => (map as any).colT0 as number };
  }

  it('fills a short hole with the incoming column', () => {
    const { map, cols } = mk();
    map.pushColumn(col(T)); map.pushColumn(col(T + 1000)); map.pushColumn(col(T + 4000));
    const c = cols();
    expect(c.length).toBe(5);
    for (let i = 0; i < 5; i++) expect(c[i]).toBeDefined();
    expect(c[2]).toBe(c[4]); expect(c[3]).toBe(c[4]);
    expect(c[1]!.t).toBe(T + 1000);
  });

  it('leaves a long hole (more than 5 columns) empty', () => {
    const { map, cols } = mk();
    map.pushColumn(col(T)); map.pushColumn(col(T + 8000));
    const c = cols();
    expect(c.length).toBe(9);
    for (let i = 1; i < 8; i++) expect(c[i]).toBeUndefined();
  });

  it('a hole of exactly 5 columns fills, 6 does not', () => {
    const a = mk(); a.map.pushColumn(col(T)); a.map.pushColumn(col(T + 6000));
    expect(a.cols().every(Boolean)).toBe(true);
    const b = mk(); b.map.pushColumn(col(T)); b.map.pushColumn(col(T + 7000));
    expect(b.cols()[3]).toBeUndefined();
  });

  it('duplicate and out-of-order columns fill nothing', () => {
    const { map, cols } = mk();
    map.pushColumn(col(T)); map.pushColumn(col(T + 5000)); // 4 filled
    map.pushColumn(col(T + 2000)); // out of order: overwrites its own slot only
    map.pushColumn(col(T + 5000)); // duplicate
    expect(cols().length).toBe(6);
    const d = mk();
    d.map.pushColumn(col(T)); d.map.pushColumn(col(T + 1000)); d.map.pushColumn(col(T));
    expect(d.cols().length).toBe(2);
  });

  it('out-of-order column does not fill an empty hole behind the newest', () => {
    const { map, cols } = mk();
    map.pushColumn(col(T)); map.pushColumn(col(T + 20_000)); // long hole stays blank
    map.pushColumn(col(T + 10_000)); // behind newest
    const c = cols();
    expect(c[5]).toBeUndefined(); expect(c[9]).toBeUndefined(); expect(c[11]).toBeUndefined();
    expect(c[10]!.t).toBe(T + 10_000);
  });

  it('restores a late cache behind the live edge and leaves its gaps unpainted', () => {
    const { map, cols } = mk();
    const live = col(T + 5000);
    map.pushColumn(live);
    map.restoreColumns([col(T), col(T + 2000), col(T + 5000)], T + 6000);
    expect(cols()[0]?.t).toBe(T);
    expect(cols()[1]).toBeUndefined();
    expect(cols()[2]?.t).toBe(T + 2000);
    expect(cols()[5]).toBe(live);

    map.reset();
    map.restoreColumns([col(T)], T + 3000);
    map.pushColumn(col(T + 3000));
    expect(cols()[1]).toBeUndefined();
    expect(cols()[2]).toBeUndefined();
  });

  it('recomputes the colour range immediately when richer cached depth joins a thin live column', () => {
    const { map } = mk();
    const sample = (t: number, usd: number) => ({ t, p0: 100, bin: 1,
      bids: new Float32Array([usd, usd * 4]), asks: new Float32Array([usd, usd * 4]) });
    map.pushColumn(sample(T + 9000, 10_000));
    map.restoreColumns([sample(T, 1_000_000), sample(T + 1000, 500_000)], T + 10_000);
    expect((map as unknown as { win: { hi: number } }).win.hi).toBe(4_000_000);
  });

  it('fills are derived: not real columns for window or last-column logic', () => {
    const { map } = mk();
    map.pushColumn(col(T)); map.pushColumn(col(T + 3000));
    expect((map as any).isFill(1)).toBe(true);
    expect((map as any).isFill(2)).toBe(true);
    expect((map as any).isFill(0)).toBe(false);
    expect((map as any).isFill(3)).toBe(false);
  });

  it('after a trim re-bases colT0, filled entries still line up with their times', () => {
    const { map, cols, t0 } = mk();
    const cap = (map as any).stripCap as number;
    map.pushColumn(col(T)); map.pushColumn(col(T + 2000));
    const far = T + (cap - 1) * 1000;
    map.pushColumn(col(far - 1000)); // long hole, blank
    map.pushColumn(col(far));
    map.pushColumn(col(far + 3000)); // forces trim, fills far+1000..far+2000
    expect(t0()).toBeGreaterThan(T);
    const c = cols(), base = t0();
    const i = (t: number) => (t - base) / 1000;
    expect(c[i(far + 3000)]!.t).toBe(far + 3000);
    expect(c[i(far + 1000)]).toBe(c[i(far + 3000)]);
    expect(c[i(far + 2000)]).toBe(c[i(far + 3000)]);
    expect((map as any).isFill(i(far + 1000))).toBe(true);
    expect((map as any).isFill(i(far + 3000))).toBe(false);
  });
});
