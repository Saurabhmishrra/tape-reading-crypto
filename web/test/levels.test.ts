import { describe, expect, it } from 'vitest';
import { gradeWords, hitAlpha, hitMark, levelName, levelStyle } from '../src/ui/map/levels';
import { mergeTags } from '../src/ui/map/tags';
import type { Grade } from '../src/grade/gradeFor';
import type { GradedLevel } from '../src/ui/map/renderer';
import type { Hit } from '../src/app/hits';

const level = (grade: Grade, over: Partial<GradedLevel> = {}): GradedLevel => ({
  id: 'L1', coin: 'BTC', type: 'stop_cluster', scope: null, side: 'support', price: 45780, lo: 45770, hi: 45790,
  far: null, usd: 2.2e6, name: null, source: 'hyperliquid', grade, ...over,
});

describe('levelStyle', () => {
  it('random is grey and dashed [6,3]', () => {
    const s = levelStyle({ state: 'random', d: 0, n: 80, source: 'live' });
    expect(s.dash).toEqual([6, 3]);
    expect(s.alpha).toBe(0.95);
    expect(s.width).toBe(1.5);
    expect(s.color).toBe('#8B929A');
  });
  it('breaks is amber dashed [10,4]; holds is bone solid', () => {
    const b = levelStyle({ state: 'breaks', d: -0.4, n: 212, source: 'live' });
    const h = levelStyle({ state: 'holds', d: 0.12, n: 50, source: 'ref' });
    expect(b.dash).toEqual([10, 4]);
    expect(h.dash).toEqual([]);
    expect(b.width).toBe(2);
    expect(b.alpha).toBe(1);
    expect(b.color).toBe('#F5B83D');
    expect(h.width).toBe(1.5);
    expect(h.alpha).toBe(1);
    expect(h.color).toBe('#F2EDE4');
  });
  it('collecting is dimmer and dashed [4,4]; exploratory draws as random', () => {
    const c = levelStyle({ state: 'collecting', d: null, n: 7, source: 'live' });
    expect(c.dash).toEqual([4, 4]);
    expect(c.alpha).toBe(0.8);
    expect(c.width).toBe(1.5); // every level line is at least 1.5 px
    expect(levelStyle({ state: 'exploratory', d: 0.2, n: 70, source: 'live' }).dash).toEqual([6, 3]);
  });
});

describe('gradeWords', () => {
  it('says it in words, with the whole-number points', () => {
    expect(gradeWords({ state: 'breaks', d: -0.31, n: 272, source: 'live' })).toBe('held 31 pts less often than random');
    expect(gradeWords({ state: 'holds', d: 0.12, n: 50, source: 'live' })).toBe('held 12 pts more often than random');
    expect(gradeWords({ state: 'random', d: 0.01, n: 90, source: 'live' })).toBe('no clear difference from random');
    expect(gradeWords({ state: 'exploratory', d: 0.3, n: 90, source: 'live' })).toBe('unconfirmed result');
    expect(gradeWords({ state: 'exploratory', d: -.02, n: 467, source: 'ref' })).toBe('historical result only');
    expect(gradeWords({ state: 'collecting', d: null, n: 7, source: 'live' })).toBe('collecting 7 of 20');
  });
});

describe('levelName', () => {
  it('uses the short type label or the supplied pivot name', () => {
    const grade = { state: 'breaks', d: -0.31, n: 272, source: 'ref' } as const;
    expect(levelName(level(grade, { type: 'round' }))).toBe('Round');
    expect(levelName(level(grade, { type: 'pivot', name: 'R1' }))).toBe('R1');
    expect(levelName(level(grade, { type: 'wall', name: 'Binance', side: 'support' }))).toBe('Bid wall');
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

describe('mergeTags', () => {
  const yOf = (p: number) => (110 - p) * 19.8;
  const lv = (id: string, price: number, state: Grade['state'] = 'random') =>
    level({ state, d: 0, n: 50, source: 'live' }, { id, price, name: id });
  it('keeps far levels apart, exactly on their prices', () => {
    const tags = mergeTags([lv('A', 100), lv('B', 98)], yOf);
    expect(tags.map(t => [t.name, t.y])).toEqual([['A', yOf(100)], ['B', yOf(98)]]);
  });
  it('merges chains whose merged box then crowds a neighbour', () => {
    const tags = mergeTags([lv('A', 100), lv('B', 99.5), lv('C', 99)], yOf);
    expect(tags).toHaveLength(1);
    expect(tags[0]!.levels).toHaveLength(3);
    expect(tags[0]!.y).toBeCloseTo(yOf(99.5), 6);
    expect(tags[0]!.name).toBe('A · B +1');
  });
});
