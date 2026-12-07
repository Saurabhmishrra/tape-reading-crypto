// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer } from '../src/ui/map/renderer';

// A canvas context that accepts every call: this test is about the view event, not pixels.
const ctxStub = (): CanvasRenderingContext2D => {
  const fn: any = new Proxy(function () {}, {
    get: (_t, k) => (k === 'width' ? 10 : fn),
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
    return { map, seen };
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
