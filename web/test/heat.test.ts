import { describe, expect, it } from 'vitest';
import { autoWindow, EMPTY_WINDOW, heatColor, visibleWindow } from '../src/ui/map/heat';

describe('heatColor', () => {
  it('is transparent at zero or below, on both sides', () => {
    for (const side of ['bid', 'ask'] as const) {
      expect(heatColor(0, 1e4, 1e7, side)[3]).toBe(0);
      expect(heatColor(-5, 1e4, 1e7, side)[3]).toBe(0);
    }
  });
  it('is near white at hi: #E8FFF2 for bids, #FFEAED for asks', () => {
    expect(heatColor(1e7, 1e4, 1e7, 'bid')).toEqual([0xe8, 0xff, 0xf2, 255]);
    expect(heatColor(1e7, 1e4, 1e7, 'ask')).toEqual([0xff, 0xea, 0xed, 255]);
  });
  it('is dim green #0A2A1C at lo (not black), then walks the bid ramp stops', () => {
    expect(heatColor(1e4, 1e4, 1e7, 'bid')).toEqual([0x0a, 0x2a, 0x1c, 255]);
    const at = (t: number) => heatColor(1e4 * (1e3 ** t), 1e4, 1e7, 'bid');
    expect(at(0.3)).toEqual([0x0f, 0x5e, 0x3c, 255]);
    expect(at(0.65)).toEqual([0x19, 0xa5, 0x64, 255]);
    expect(at(0.9)).toEqual([0x5c, 0xeb, 0xa4, 255]);
  });
  it('ordinary liquidity (a third of the way up the log window) is a clear mid green or red, not near black', () => {
    const at = 1e4 * (1e3 ** 0.3);
    const [br, bg, bb] = heatColor(at, 1e4, 1e7, 'bid');
    const [ar, ag, ab] = heatColor(at, 1e4, 1e7, 'ask');
    expect(bg).toBeGreaterThanOrEqual(0x5a);
    expect(bg).toBeGreaterThan(br + 60);
    expect(bg).toBeGreaterThan(bb);
    expect(ar).toBeGreaterThanOrEqual(0x78);
    expect(ar).toBeGreaterThan(ag + 60);
    expect(ar).toBeGreaterThan(ab);
  });
  it('bids are green-dominant and asks red-dominant at high intensity', () => {
    const at = 1e4 * (1e3 ** 0.85);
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
  it('takes the 35th and 99.5th percentiles of non-zero cells', () => {
    const v = new Float32Array(1000);
    for (let i = 0; i < 200; i++) v[i] = i + 1; // 1..200, rest zero
    const { lo, hi } = autoWindow([v]);
    expect(lo).toBeGreaterThanOrEqual(70);
    expect(lo).toBeLessThanOrEqual(72);
    expect(hi).toBeGreaterThanOrEqual(198);
    expect(hi).toBeLessThanOrEqual(200);
  });
  it('is safe on empty input', () => {
    const w = autoWindow([new Float32Array(4)]);
    expect(w.hi).toBeGreaterThan(w.lo);
  });
});

describe('visibleWindow', () => {
  // seeded noise so the test is repeatable
  let seed = 7;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const ROWS = 400;
  const WALLS = [60, 200, 330];
  const grid = Array.from({ length: 600 }, () => {
    const bids = new Float32Array(ROWS);
    const asks = new Float32Array(ROWS);
    for (let k = 0; k < ROWS; k++) {
      const v = WALLS.includes(k) ? 2e7 * (0.9 + rnd() * 0.2) : 1e6 * (0.9 + rnd() * 0.2);
      if (k < 200) bids[k] = v; else asks[k] = v;
    }
    return { p0: 1000, bin: 1, bids, asks };
  });
  // cell k sits at price p0 + (k + 1) * bin
  const priceOf = (k: number) => 1000 + k + 1;
  const boxes: Array<[number, number, number, number]> = [
    [0, 599, 1001, 1400],
    [100, 400, 1040, 1250],
    [450, 520, 1050, 1340],
  ];

  it('walls stand out against uniform liquidity at any zoom', () => {
    for (const [i0, i1, pLo, pHi] of boxes) {
      const w = visibleWindow(grid, i0, i1, pLo, pHi);
      const wall = WALLS.find(k => priceOf(k) >= pLo && priceOf(k) <= pHi)!;
      const base = priceOf(wall) === pLo ? wall + 2 : wall - 1;
      const at = (k: number) => {
        const side = k < 200 ? 'bid' : 'ask';
        // position on the ramp via the colour: compare with the colour at known ramp positions
        const rgb = heatColor(grid[i0]![side === 'bid' ? 'bids' : 'asks'][k]!, w.lo, w.hi, side);
        return rgb;
      };
      const t = (k: number) => {
        const x = grid[i0]![k < 200 ? 'bids' : 'asks'][k]!;
        return Math.min(1, Math.max(0, Math.log(x / w.lo) / Math.log(w.hi / w.lo)));
      };
      expect(t(base)).toBeLessThan(0.3); // ordinary liquidity sits low on the ramp (a mid colour)
      expect(t(wall)).toBeGreaterThanOrEqual(0.93); // walls still reach the bright end
      expect(at(wall)[3]).toBe(255);
      expect(w.hi).toBeGreaterThanOrEqual(w.lo * 1.5);
    }
  });

  it('only visible cells count', () => {
    const [i0, i1, pLo, pHi] = [100, 400, 1040, 1250] as const;
    const before = visibleWindow(grid, i0, i1, pLo, pHi);
    const huge = grid.map((c, i) => {
      if (i >= i0 && i <= i1) {
        const bids = Float32Array.from(c.bids);
        const asks = Float32Array.from(c.asks);
        for (let k = 0; k < ROWS; k++) if (priceOf(k) < pLo || priceOf(k) > pHi) { bids[k] = 9e9; asks[k] = 9e9; }
        return { ...c, bids, asks };
      }
      return { ...c, bids: c.bids.map(() => 9e9), asks: c.asks.map(() => 9e9) };
    });
    expect(visibleWindow(huge, i0, i1, pLo, pHi)).toEqual(before);
  });

  it('skips missing columns and returns the fallback when nothing is visible', () => {
    expect(visibleWindow([undefined, undefined], 0, 1, 0, 1e9)).toEqual({ lo: 1e4, hi: 1e7 });
    expect(visibleWindow(grid, 0, 10, 5000, 6000)).toEqual({ lo: 1e4, hi: 1e7 });
    const w = visibleWindow([undefined, grid[0]], 0, 1, 0, 1e9);
    expect(w.hi).toBeGreaterThan(w.lo);
  });
  it('counts both sides at every sampling stride (bids 1M, asks 20M)', () => {
    // 1000 columns x rows x 2 sides: 600k cells is stride 1, 1M is stride 2, 1.4M is stride 3
    for (const rows of [300, 500, 700]) {
      const bids = new Float32Array(rows).fill(1e6);
      const asks = new Float32Array(rows).fill(2e7);
      const big = Array.from({ length: 1000 }, () => ({ p0: 1000, bin: 1, bids, asks }));
      const w = visibleWindow(big, 0, 999, 1000, 1000 + rows + 1);
      expect(w).toEqual({ lo: 1e6, hi: 2e7 });
    }
  });

  it('names the empty-window fallback', () => {
    expect(EMPTY_WINDOW).toEqual({ lo: 1e4, hi: 1e7 });
    expect(visibleWindow([], 0, 1, 0, 1)).toEqual(EMPTY_WINDOW);
  });
});
