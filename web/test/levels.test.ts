import { describe, expect, it } from 'vitest';
import { levelStyle } from '../src/ui/map/levels';
import type { Grade } from '../src/grade/gradeFor';

describe('levelStyle', () => {
  it('random is faint and dashed', () => {
    const s = levelStyle({ state: 'random', d: 0, n: 80, source: 'live' });
    expect(s.dash.length).toBeGreaterThan(0);
    expect(s.alpha).toBeLessThanOrEqual(0.45);
    expect(s.tag).toBe('≈ random');
  });
  it('breaks and holds are solid, with their tags', () => {
    const b = levelStyle({ state: 'breaks', d: -0.4, n: 212, source: 'live' });
    expect(b.tag).toBe('breaks −40 pts');
    expect(b.dash).toEqual([]);
    const h = levelStyle({ state: 'holds', d: 0.12, n: 50, source: 'ref' });
    expect(h.tag).toBe('holds +12 pts · ref');
    expect(h.dash).toEqual([]);
    expect(h.color).not.toBe(b.color);
  });
  it('collecting is dotted and shows n/20', () => {
    const s = levelStyle({ state: 'collecting', d: null, n: 7 } as Grade);
    expect(s.tag).toBe('collecting 7/20');
    expect(s.dash.length).toBeGreaterThan(0);
  });
  it('appends · ref to the random tag too', () => {
    expect(levelStyle({ state: 'random', d: 0, n: 90, source: 'ref' }).tag).toBe('≈ random · ref');
  });
});
