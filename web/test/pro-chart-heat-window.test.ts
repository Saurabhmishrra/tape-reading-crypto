// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer } from '../src/ui/map/renderer';

const T0 = 1_000_000_000;
const MIN = 60_000;
const candles = Array.from({ length: 30 }, (_, i) => ({ t: T0 + i * MIN, o: 100, h: 101, l: 99, c: 100, v: 1 }));
const col = (t: number, usd: number) => ({ t, p0: 100, bin: 1, bids: new Float32Array(4).fill(usd), asks: new Float32Array(4).fill(usd) }) as never;

describe('heat window follows the view', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };

  beforeEach(() => {
    vi.useFakeTimers();
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn),
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  it('the renderer recomputes the window about 500 ms after the view settles, not on every pointer move', () => {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    const legend = vi.fn();
    map.setHooks({ legend });
    map.setCandles(candles as never);
    map.pushColumn(col(T0, 5)); // first column sets the starting window: tiny values
    for (let i = 1; i < 200; i++) map.pushColumn(col(T0 + i * 1000, 1e6));
    map.setView({ t0: T0, t1: T0 + 120_000, p0: 95, p1: 105 }); // a view with room to zoom either way
    flush();
    vi.advanceTimersByTime(600); // let the load-time recompute settle
    flush();
    // force the window off the on-screen data so a recompute has something to change
    (map as unknown as { win: { lo: number; hi: number } }).win = { lo: 5, hi: 7.5 };
    map.draw();
    legend.mockClear();
    const wheel = (dy: number) => {
      const e = new MouseEvent('wheel', { clientX: 400, clientY: 200, cancelable: true });
      Object.defineProperty(e, 'deltaY', { value: dy });
      canvas.dispatchEvent(e);
    };
    for (let i = 0; i < 5; i++) { wheel(i % 2 ? 40 : -40); flush(); if (i < 4) vi.advanceTimersByTime(100); flush(); }
    expect(legend).not.toHaveBeenCalled(); // bursts keep resetting the timer
    vi.advanceTimersByTime(499);
    flush();
    expect(legend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    flush();
    expect(legend).toHaveBeenCalledTimes(1);
    const [lo] = legend.mock.calls[0]!;
    expect(lo).toBeGreaterThan(1e5);
  });

  it('while live with columns arriving, a zoom recomputes the window about 500 ms later, not after 60 more columns', () => {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    const legend = vi.fn();
    map.setHooks({ legend });
    map.setCandles(candles as never);
    map.pushColumn(col(T0, 5));
    for (let i = 1; i < 200; i++) map.pushColumn(col(T0 + i * 1000, 1e6));
    flush();
    vi.advanceTimersByTime(600);
    flush();
    expect((map as unknown as { live: boolean }).live).toBe(true);
    (map as unknown as { win: { lo: number; hi: number } }).win = { lo: 5, hi: 7.5 };
    map.draw();
    legend.mockClear();
    let n = 200;
    const tick = () => { map.pushColumn(col(T0 + n++ * 1000, 1e6)); flush(); vi.advanceTimersByTime(100); flush(); };
    const e = new MouseEvent('wheel', { clientX: 400, clientY: 200, cancelable: true });
    Object.defineProperty(e, 'deltaY', { value: -40 });
    canvas.dispatchEvent(e);
    for (let i = 0; i < 4; i++) tick(); // 400 ms, view gliding with each new column
    expect(legend).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) tick();
    expect(legend).toHaveBeenCalledTimes(1);
    expect(legend.mock.calls[0]![0]).toBeGreaterThan(1e5);
  });
});
