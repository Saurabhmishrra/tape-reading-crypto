import { describe, expect, it } from 'vitest';
import { confirm, rowKey } from '../src/grade/confirmation';
import vectors from '../../contract/fixtures/confirmation_vectors.json';

describe('confirmation rule (R16) shared vectors', () => {
  it('has at least the five required cases', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(5);
  });
  for (const c of vectors as any[]) {
    it(c.name, () => {
      const rows = confirm(c.rows.map((r: any) => ({ ...r })), c.blocks);
      expect(rows.length).toBe(c.expected.length);
      rows.forEach((row: any, i: number) => {
        for (const [key, value] of Object.entries(c.expected[i])) expect([key, row[key], rowKey(row)]).toEqual([key, value, rowKey(row)]);
      });
    });
  }
  it('gives every row both flags', () => {
    const [row] = confirm([{ coin: 'BTC', type: 'round', scope: null, side: '*', bucket: 'all', n: 5 } as any], {});
    expect([row!.exploratory, row!.confirmed]).toEqual([false, false]);
  });
});
