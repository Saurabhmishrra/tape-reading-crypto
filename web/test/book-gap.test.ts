// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer } from '../src/ui/map/renderer';

const T0 = 1_000_000_000;
const MIN = 60_000;
const candles = Array.from({ length: 30 }, (_, i) => ({ t: T0 + i * MIN, o: 100, h: 101, l: 99, c: 100, v: 1 }));
const col = (t: number, usd: number) => ({ t, p0: 100, bin: 1, bids: new Float32Array(4).fill(usd), asks: new Float32Array(4).fill(usd) }) as never;

describe('current book in the gap right of now', () => {
  let frames: Array<() => void> = [];
  let images: Array<{ args: number[]; alpha: number }> = [];
  let fills: Array<{ args: number[]; style: string }> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };

  beforeEach(() => {
    vi.useFakeTimers();
    frames = []; images = []; fills = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const state: Record<string, unknown> = { globalAlpha: 1, fillStyle: '' };
    const g: any = new Proxy(state, {
      get: (t, k: string) => {
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'createImageData') return (w: number, h: number) => ({ data: new Uint8ClampedArray(4 * w * h) });
        if (k === 'drawImage') return (_img: unknown, ...a: number[]) => { images.push({ args: a, alpha: t.globalAlpha as number }); };
        if (k === 'fillRect') return (...a: number[]) => { fills.push({ args: a, style: String(t.fillStyle) }); };
        return k in t ? t[k] : () => {};
      },
      set: (t, k: string, v) => { t[k] = v; return true; },
    });
    HTMLCanvasElement.prototype.getContext = (() => g) as never;
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount() {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    map.setCandles(candles as never);
    for (let i = 0; i < 200; i++) map.pushColumn(col(T0 + i * 1000, 1e6));
    flush();
    return map;
  }
  const newest = T0 + 200 * 1000; // end of the newest column
  const gapImages = () => images.filter(i => i.args.length === 8 && i.args[2] === 1);

  it('a view ending past the newest column stretches that column to the plot right edge at alpha 0.55, with a divider', () => {
    const map = mount();
    map.setView({ t0: T0 + 100_000, t1: T0 + 230_000, p0: 95, p1: 105 });
    images = []; fills = [];
    map.draw();
    const m = map as unknown as { xOf(t: number): number; view: { t1: number }; plot(): { l: number; w: number } };
    const x = m.xOf(newest);
    const right = m.plot().l + m.plot().w;
    expect(x).toBeLessThan(right);
    const hit = gapImages();
    expect(hit).toHaveLength(1);
    expect(hit[0]!.alpha).toBe(0.55);
    expect(hit[0]!.args[0]).toBe(199); // the newest strip column
    expect(hit[0]!.args[4]).toBeCloseTo(x, 6);
    expect(hit[0]!.args[6]).toBeCloseTo(right - x, 6);
    expect(fills.some(f => f.args[0] === Math.floor(x) && f.args[2] === 1 && f.style === '#2A2F36')).toBe(true);
  });

  it('a view ending before the newest column draws no gap column', () => {
    const map = mount();
    map.setView({ t0: T0 + 50_000, t1: T0 + 150_000, p0: 95, p1: 105 });
    images = []; fills = [];
    map.draw();
    expect(gapImages()).toHaveLength(0);
  });
});
