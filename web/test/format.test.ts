import { describe, expect, it } from 'vitest';
import { fmtBps, fmtIst, fmtPts, fmtUsd } from '../src/util/format';

describe('format', () => {
  it('fmtUsd', () => {
    expect(fmtUsd(4.2e6)).toBe('$4.2M');
    expect(fmtUsd(850e3)).toBe('$850K');
    expect(fmtUsd(1.2e9)).toBe('$1.2B');
    expect(fmtUsd(999_500)).toBe('$1.0M');
    expect(fmtUsd(999_499)).toBe('$999K');
    expect(fmtUsd(999_950_000)).toBe('$1.0B');
  });
  it('fmtBps uses a real minus', () => {
    expect(fmtBps(-4)).toBe('−4.0 bps');
    expect(fmtBps(12.34)).toBe('+12.3 bps');
  });
  it('fmtPts', () => {
    expect(fmtPts(0.4)).toBe('+40 pts');
    expect(fmtPts(-0.13)).toBe('−13 pts');
  });
  it('fmtIst', () => {
    expect(fmtIst(Date.UTC(2026, 11, 6, 14, 45))).toBe('20:15 IST');
  });
});
