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
