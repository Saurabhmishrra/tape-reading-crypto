import { describe, expect, it } from 'vitest';
import { autoWindow, heatColor } from '../src/ui/map/heat';

describe('heatColor', () => {
  it('is transparent at zero or below', () => {
    expect(heatColor(0, 1e4, 1e7, 'size', 'bid')[3]).toBe(0);
    expect(heatColor(-5, 1e4, 1e7, 'sides', 'ask')[3]).toBe(0);
  });
  it('is white at hi in size mode', () => {
    expect(heatColor(1e7, 1e4, 1e7, 'size', 'bid')).toEqual([255, 255, 255, 255]);
  });
  it('is #1B1446 at lo', () => {
    expect(heatColor(1e4, 1e4, 1e7, 'size', 'ask')).toEqual([0x1b, 0x14, 0x46, 255]);
  });
  it('is monotonic in brightness on a log scale', () => {
    const lum = (c: number[]) => c[0]! + c[1]! + c[2]!;
    const a = lum(heatColor(1e5, 1e4, 1e7, 'size', 'bid'));
    const b = lum(heatColor(1e6, 1e4, 1e7, 'size', 'bid'));
    expect(b).toBeGreaterThan(a);
  });
  it('sides mode tints bids cyan and asks coral at mid scale', () => {
    const bid = heatColor(3.2e5, 1e4, 1e7, 'sides', 'bid');
    const ask = heatColor(3.2e5, 1e4, 1e7, 'sides', 'ask');
    expect(bid[2]).toBeGreaterThan(bid[0]!);
    expect(ask[0]).toBeGreaterThan(ask[2]!);
  });
});

describe('autoWindow', () => {
  it('takes the 50th and 99.5th percentiles of non-zero cells', () => {
    const v = new Float32Array(1000);
    for (let i = 0; i < 200; i++) v[i] = i + 1; // 1..200, rest zero
    const { lo, hi } = autoWindow([v]);
    expect(lo).toBeGreaterThanOrEqual(99);
    expect(lo).toBeLessThanOrEqual(102);
    expect(hi).toBeGreaterThanOrEqual(198);
    expect(hi).toBeLessThanOrEqual(200);
  });
  it('is safe on empty input', () => {
    const w = autoWindow([new Float32Array(4)]);
    expect(w.hi).toBeGreaterThan(w.lo);
  });
});
