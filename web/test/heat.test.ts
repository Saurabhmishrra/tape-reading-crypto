import { describe, expect, it } from 'vitest';
import { autoWindow, heatColor } from '../src/ui/map/heat';

describe('heatColor', () => {
  it('is transparent at zero or below, on both sides', () => {
    for (const side of ['bid', 'ask'] as const) {
      expect(heatColor(0, 1e4, 1e7, side)[3]).toBe(0);
      expect(heatColor(-5, 1e4, 1e7, side)[3]).toBe(0);
    }
  });
  it('is near white at hi: #D9FFEA for bids, #FFE3E7 for asks', () => {
    expect(heatColor(1e7, 1e4, 1e7, 'bid')).toEqual([0xd9, 0xff, 0xea, 255]);
    expect(heatColor(1e7, 1e4, 1e7, 'ask')).toEqual([0xff, 0xe3, 0xe7, 255]);
  });
  it('is ink #0A0B0D at lo, then walks the bid ramp stops', () => {
    expect(heatColor(1e4, 1e4, 1e7, 'bid')).toEqual([0x0a, 0x0b, 0x0d, 255]);
    const at = (t: number) => heatColor(1e4 * (1e3 ** t), 1e4, 1e7, 'bid');
    expect(at(0.45)).toEqual([0x07, 0x26, 0x1a, 255]);
    expect(at(0.75)).toEqual([0x0b, 0x5e, 0x3b, 255]);
    expect(at(0.93)).toEqual([0x1f, 0xcb, 0x7a, 255]);
  });
  it('bids are green-dominant and asks red-dominant at high intensity', () => {
    const at = 1e4 * (1e3 ** 0.93);
    const [br, bg, bb] = heatColor(at, 1e4, 1e7, 'bid');
    const [ar, ag, ab] = heatColor(at, 1e4, 1e7, 'ask');
    expect(bg).toBeGreaterThan(br);
    expect(bg).toBeGreaterThan(bb);
    expect(ar).toBeGreaterThan(ag);
    expect(ar).toBeGreaterThan(ab);
  });
  it('is monotonic in brightness on a log scale', () => {
    const lum = (c: number[]) => c[0]! + c[1]! + c[2]!;
    for (const side of ['bid', 'ask'] as const) {
      const a = lum(heatColor(1e5, 1e4, 1e7, side));
      const b = lum(heatColor(1e6, 1e4, 1e7, side));
      expect(b).toBeGreaterThan(a);
    }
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
