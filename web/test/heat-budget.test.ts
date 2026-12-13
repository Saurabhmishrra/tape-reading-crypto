// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { MapRenderer } from '../src/ui/map/renderer';

it('keeps 30 minutes of BTC-scale heat under 6 MiB of RGBA and 20 canvas uploads', () => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  let calls = 0;
  const ctx = {
    clearRect() {},
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: () => { calls++; },
  };
  const stub = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
  try {
    const chart = new MapRenderer(document.createElement('canvas'));
    const bids = new Float32Array(485), asks = bids.slice();
    bids[240] = 50000;
    const cols = Array.from({ length: 1800 }, (_, i) => ({ t: 1000000 + i * 1000, p0: 46000 + i % 8 * 10, bin: 10, bids, asks }));
    chart.restoreColumns(cols, cols.at(-1)!.t);
    const strip = chart['strip'];
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(20);
    expect(strip.width * strip.height * 4).toBeLessThan(6 * 1024 ** 2);
    expect(strip.width).toBeGreaterThanOrEqual(cols.length);
    expect(strip.height).toBeGreaterThanOrEqual(492);
    chart.pushColumn({ ...cols[0]!, t: 1000000 + 2100 * 1000 });
    expect(strip.width).toBeGreaterThan(2100);
    expect(chart.firstSecond()).toBe(cols[0]!.t);
  } finally { stub.mockRestore(); vi.unstubAllGlobals(); }
});
