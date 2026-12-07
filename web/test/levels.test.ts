import { describe, expect, it } from 'vitest';
import { gradeWords, hitAlpha, hitMark, levelStyle, levelTagParts } from '../src/ui/map/levels';
import type { Grade } from '../src/grade/gradeFor';
import type { GradedLevel } from '../src/ui/map/renderer';
import type { Hit } from '../src/app/hits';

const level = (grade: Grade, over: Partial<GradedLevel> = {}): GradedLevel => ({
  id: 'L1', coin: 'BTC', type: 'stop_cluster', scope: null, side: 'support', price: 45780, lo: 45770, hi: 45790,
  far: null, usd: 2.2e6, name: null, source: 'hyperliquid', grade, ...over,
});
const roles = (l: GradedLevel) => levelTagParts(l).map(p => p.role);

describe('levelStyle', () => {
  it('random is grey and dotted [2,4]', () => {
    const s = levelStyle({ state: 'random', d: 0, n: 80, source: 'live' });
    expect(s.dash).toEqual([2, 4]);
    expect(s.alpha).toBe(0.8);
    expect(s.width).toBe(1.5);
    expect(s.color).toBe('#8B929A');
  });
  it('breaks is amber dashed [8,5]; holds is bone solid', () => {
    const b = levelStyle({ state: 'breaks', d: -0.4, n: 212, source: 'live' });
    const h = levelStyle({ state: 'holds', d: 0.12, n: 50, source: 'ref' });
    expect(b.dash).toEqual([8, 5]);
    expect(h.dash).toEqual([]);
    expect(b.width).toBe(2);
    expect(b.alpha).toBe(0.95);
    expect(b.color).toBe('#F5B83D');
    expect(h.width).toBe(1.5);
    expect(h.alpha).toBe(0.85);
    expect(h.color).toBe('#F2EDE4');
  });
  it('collecting is faint and dotted [1,5]; exploratory draws as random', () => {
    const c = levelStyle({ state: 'collecting', d: null, n: 7, source: 'live' });
    expect(c.dash).toEqual([1, 5]);
    expect(c.alpha).toBe(0.6);
    expect(c.width).toBe(1);
    expect(levelStyle({ state: 'exploratory', d: 0.2, n: 70, source: 'live' }).dash).toEqual([2, 4]);
  });
});

describe('gradeWords', () => {
  it('says it in words, with the whole-number points', () => {
    expect(gradeWords({ state: 'breaks', d: -0.31, n: 272, source: 'live' })).toBe('held 31 pts less often than random');
    expect(gradeWords({ state: 'holds', d: 0.12, n: 50, source: 'live' })).toBe('held 12 pts more often than random');
    expect(gradeWords({ state: 'random', d: 0.01, n: 90, source: 'live' })).toBe('held about as often as random');
    expect(gradeWords({ state: 'exploratory', d: 0.3, n: 90, source: 'live' })).toBe('held about as often as random');
    expect(gradeWords({ state: 'collecting', d: null, n: 7, source: 'live' })).toBe('collecting 7 of 20');
  });
});

describe('levelTagParts', () => {
  it('worse: name, size, grade, no ref', () => {
    const parts = levelTagParts(level({ state: 'breaks', d: -0.31, n: 272, source: 'live' }));
    expect(parts).toEqual([
      { text: 'Stops', role: 'name' },
      { text: '$2.2M', role: 'size' },
      { text: 'held 31 pts less often than random', role: 'grade' },
    ]);
  });
  it('random', () => {
    const parts = levelTagParts(level({ state: 'random', d: 0, n: 90, source: 'live' }, { type: 'pivot', usd: null }));
    expect(parts).toEqual([
      { text: 'Pivot', role: 'name' },
      { text: 'held about as often as random', role: 'grade' },
    ]);
  });
  it('collecting', () => {
    const parts = levelTagParts(level({ state: 'collecting', d: null, n: 7, source: 'live' }, { type: 'forced_flow' }));
    expect(parts.map(p => p.text)).toEqual(['Forced flow', '$2.2M', 'collecting 7 of 20']);
  });
  it('ref part only when the grade came from the reference row', () => {
    expect(roles(level({ state: 'breaks', d: -0.2, n: 99, source: 'ref' }))).toEqual(['name', 'size', 'grade', 'ref']);
    expect(levelTagParts(level({ state: 'breaks', d: -0.2, n: 99, source: 'ref' })).at(-1)).toEqual({ text: 'ref', role: 'ref' });
    expect(roles(level({ state: 'breaks', d: -0.2, n: 99, source: 'live' }))).not.toContain('ref');
    expect(roles(level({ state: 'breaks', d: -0.2, n: 99, source: 'device' }))).not.toContain('ref');
  });
  it('walls read as bid or ask walls', () => {
    const wall = level({ state: 'random', d: 0, n: 90, source: 'device' }, { type: 'wall', name: 'Binance', side: 'support' });
    expect(levelTagParts(wall)[0]).toEqual({ text: 'Bid wall', role: 'name' });
  });
  it('no part holds a middle dot', () => {
    for (const source of ['live', 'ref'] as const) {
      for (const state of ['breaks', 'holds', 'random', 'collecting'] as const) {
        for (const p of levelTagParts(level({ state, d: 0.1, n: 5, source }))) expect(p.text).not.toContain('·');
      }
    }
  });
});

describe('hit rings', () => {
  const hit: Hit = { t: 1_000_000, levelId: 'L1', px: 45781, side: 'sell', usd: 3e5, sweep: false,
    level: level({ state: 'random', d: 0, n: 1, source: 'ref' }) };
  it('alpha is 0.95 fresh, falls linearly, and floors at 0.35 from 25 s on', () => {
    expect(hitAlpha(0)).toBeCloseTo(0.95, 10);
    expect(hitAlpha(12_500)).toBeCloseTo(0.65, 10);
    expect(hitAlpha(25_000)).toBeCloseTo(0.35, 10);
    expect(hitAlpha(60_000)).toBeCloseTo(0.35, 10);
    expect(hitAlpha(-500)).toBeCloseTo(0.95, 10);
  });
  it('sits on the level price in the level grade colour', () => {
    const lv = level({ state: 'breaks', d: -0.3, n: 100, source: 'live' });
    const m = hitMark(hit, [lv], hit.t + 12_500)!;
    expect(m.t).toBe(hit.t);
    expect(m.price).toBe(45780);
    expect(m.color).toBe('#F5B83D');
    expect(m.alpha).toBeCloseTo(0.65, 10);
    expect(m.radius).toBeCloseTo(5 + 6 * 0.5, 10);
  });
  it('an old hit stays faint with the smallest ring', () => {
    const lv = level({ state: 'holds', d: 0.3, n: 100, source: 'live' });
    const m = hitMark(hit, [lv], hit.t + 60_000)!;
    expect(m.alpha).toBeCloseTo(0.35, 10);
    expect(m.radius).toBe(5);
    expect(m.color).toBe('#F2EDE4');
  });
  it('skips a hit whose level is gone', () => {
    const lv = level({ state: 'breaks', d: -0.3, n: 100, source: 'live' }, { id: 'other' });
    expect(hitMark(hit, [lv], hit.t)).toBeNull();
    expect(hitMark(hit, [], hit.t)).toBeNull();
  });
});
