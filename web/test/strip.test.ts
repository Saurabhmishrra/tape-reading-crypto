import { describe, expect, it } from 'vitest';
import { MAX_STRIP_PIXELS, pruneBefore, stripGeometry } from '../src/ui/map/strip';

describe('stripGeometry', () => {
  it('keeps the area under the cap for any bin count', () => {
    for (const bins of [100, 480, 1365, 2000, 5000, 20000]) {
      const g = stripGeometry(bins);
      expect(g.rows * g.cols).toBeLessThanOrEqual(MAX_STRIP_PIXELS);
      expect(g.rows).toBeGreaterThanOrEqual(Math.min(bins, 15625));
      expect(g.cols).toBeGreaterThan(0);
    }
  });
  it('keeps the full 4096 columns for a normal grid', () => {
    expect(stripGeometry(480)).toEqual({ rows: 1440, cols: 4096 });
  });
});

describe('pruneBefore', () => {
  it('drops old items and keeps the rest', () => {
    const a = [{ t: 1 }, { t: 5 }, { t: 9 }];
    expect(pruneBefore(a, 5)).toEqual([{ t: 5 }, { t: 9 }]);
  });
  it('returns the same array when nothing is old', () => {
    const a = [{ t: 6 }, { t: 9 }];
    expect(pruneBefore(a, 5)).toBe(a);
  });
});
