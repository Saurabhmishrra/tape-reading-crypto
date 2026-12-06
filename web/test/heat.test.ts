import { describe, expect, it } from 'vitest';
import { autoWindow, heatColor } from '../src/ui/map/heat';

describe('heatColor', () => {
  it('is transparent at zero or below', () => {
    expect(heatColor(0, 1e4, 1e7)[3]).toBe(0);
    expect(heatColor(-5, 1e4, 1e7)[3]).toBe(0);
  });
  it('is #F4FFFB at hi', () => {
    expect(heatColor(1e7, 1e4, 1e7)).toEqual([0xf4, 0xff, 0xfb, 255]);
  });
  it('is ink #091113 at lo, then indigo, teal and mint on the way up', () => {
    expect(heatColor(1e4, 1e4, 1e7)).toEqual([0x09, 0x11, 0x13, 255]);
    // log position 0.12, 0.42 and 0.74 of the window are the indigo, teal and mint stops
    const at = (t: number) => heatColor(1e4 * (1e3 ** t), 1e4, 1e7);
    expect(at(0.12)).toEqual([0x16, 0x0f, 0x38, 255]);
    expect(at(0.42)).toEqual([0x1f, 0x5c, 0x6b, 255]);
    expect(at(0.74)).toEqual([0x8f, 0xe3, 0xc8, 255]);
  });
  it('is monotonic in brightness on a log scale', () => {
    const lum = (c: number[]) => c[0]! + c[1]! + c[2]!;
    const a = lum(heatColor(1e5, 1e4, 1e7));
    const b = lum(heatColor(1e6, 1e4, 1e7));
    expect(b).toBeGreaterThan(a);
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
