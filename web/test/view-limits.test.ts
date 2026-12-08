import { describe, expect, it } from 'vitest';
import { LIVE_MARGIN, clampTime, liveWindow } from '../src/ui/map/viewLimits';

const span = { oldest: 0, newest: 10_000_000 };
const view = (t0: number, t1: number) => ({ t0, t1, p0: 5, p1: 9 });
const MIN = 60_000, MAX = 8 * 3_600_000;

describe('clampTime', () => {
  it('pulls a window dragged past the right limit back to newest + 10% of its span', () => {
    const v = clampTime(view(9_000_000, 11_000_000), span, MIN, MAX);
    expect(v.t1).toBeCloseTo(span.newest + LIVE_MARGIN * 2_000_000, 6);
    expect(v.t1 - v.t0).toBeCloseTo(2_000_000, 6);
  });
  it('pushes a window dragged before the oldest data back so t0 is the oldest', () => {
    const v = clampTime(view(-500_000, 1_500_000), span, MIN, MAX);
    expect(v.t0).toBe(0);
    expect(v.t1 - v.t0).toBeCloseTo(2_000_000, 6);
  });
  it('leaves price alone and a window inside the limits untouched', () => {
    const v = clampTime(view(2_000_000, 4_000_000), span, MIN, MAX);
    expect(v).toEqual(view(2_000_000, 4_000_000));
  });
  it('shrinks a span wider than the data plus margin to fit', () => {
    const v = clampTime(view(-20_000_000, 20_000_000), span, MIN, 10 * MAX);
    expect(v.t0).toBeCloseTo(0, 6);
    expect(v.t1).toBeCloseTo(span.newest + LIVE_MARGIN * (v.t1 - v.t0), 6);
  });
  it('caps the span at maxSpan and floors it at minSpan', () => {
    const wide = clampTime(view(0, 9_000_000), span, MIN, 3_000_000);
    expect(wide.t1 - wide.t0).toBe(3_000_000);
    const thin = clampTime(view(4_000_000, 4_010_000), span, MIN, MAX);
    expect(thin.t1 - thin.t0).toBe(MIN);
  });
});

describe('liveWindow', () => {
  it('puts the right edge 10% of the span past the newest data', () => {
    expect(liveWindow(1_000_000, 600_000)).toEqual({ t0: 460_000, t1: 1_060_000 });
  });
});
