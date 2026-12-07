import { describe, expect, it } from 'vitest';
import { confirm, rowKey, tSf } from '../src/grade/confirmation';
import fixture from '../../contract/fixtures/confirmation_vectors.json';
import tVectors from '../../contract/fixtures/t_sf_vectors.json';

const vectors = fixture.cases as any[];
describe('confirmation rule (R16, R18) shared vectors', () => {
  it('states that the languages do not share an RNG stream', () => {
    expect(fixture.comment).toContain('RNG');
  });
  it('has at least the five required cases', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(5);
  });
  for (const c of vectors as any[]) {
    it(c.name, () => {
      const size = c.family_size ?? c.rows.length;
      const rows: any[] = [];
      for (let i = 0; i < c.rows.length; i += size) rows.push(...confirm(c.rows.slice(i, i + size).map((r: any) => ({ ...r })), c.blocks));
      if (c.max_confirmed_total !== undefined) expect(rows.filter(r => r.confirmed).length).toBeLessThanOrEqual(c.max_confirmed_total);
      if (c.expected_exploratory_count_range) {
        const [lo, hi] = c.expected_exploratory_count_range, count = rows.filter(r => r.exploratory).length;
        expect(count).toBeGreaterThanOrEqual(lo);
        expect(count).toBeLessThanOrEqual(hi);
      }
      expect(rows.length).toBe(c.rows.length);
      c.expected.forEach((want: any, i: number) => {
        for (const [key, value] of Object.entries(want)) expect([key, rows[i][key], rowKey(rows[i])]).toEqual([key, value, rowKey(rows[i])]);
      });
    });
  }
  it('computes the Student t upper tail like the reference vectors', () => {
    for (const v of tVectors) expect(tSf(v.t, v.df)).toBeCloseTo(v.p, 9);
  });
  it('never confirms with fewer than five held-out days', () => {
    const row = { coin: 'BTC', type: 'round', scope: null, side: '*', bucket: 'all', n: 100 } as any;
    const mk = (n: number, noise: number) => ({ [rowKey(row)]: Array.from({ length: n }, (_, i) => [i, 2 + (Math.floor(i / 4) % 2) * (noise || .5), 5] as [number, number, number]) });
    expect(confirm([{ ...row }], mk(100, 0))[0]!.confirmed).toBe(true);
    const out = confirm([{ ...row }], mk(13, .1))[0]!;
    expect([out.exploratory, out.confirmed]).toEqual([true, false]);
  });
  it('gives every row both flags', () => {
    const [row] = confirm([{ coin: 'BTC', type: 'round', scope: null, side: '*', bucket: 'all', n: 5 } as any], {});
    expect([row!.exploratory, row!.confirmed]).toEqual([false, false]);
  });
});
