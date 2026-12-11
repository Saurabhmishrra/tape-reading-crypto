import { describe, expect, it } from 'vitest';
import { scorecardFromRows } from '../src/grade/stats';
import fixture from '../../contract/fixtures/pulled_wall_rows.json';

describe('pulled walls are left out of the hold comparison (shared vector)', () => {
  const card = scorecardFromRows(fixture.rows as any[], fixture.now);
  const star = (coin: string) => card.rows.find(r => r.coin === coin && r.side === '*' && r.bucket === '*')!;
  it('matches the Python scorecard', () => {
    for (const want of fixture.expected as any[]) {
      const got = star(want.coin) as any;
      for (const [k, x] of Object.entries(want)) {
        if (typeof x === 'number') expect(got[k], k).toBeCloseTo(x, 5);
        else expect(got[k], k).toEqual(x);
      }
    }
  });
  it('counts pulled walls in pulled_share but not in n', () => {
    const btc = star('BTC');
    expect(btc.n).toBe(4);
    expect(btc.pulled_share).toBeCloseTo(2 / 6, 9);
  });
  it('an all-pulled group still gets a row, with n 0 and too_few', () => {
    const eth = star('ETH');
    expect([eth.n, eth.verdict, eth.confirmed, eth.pulled_share]).toEqual([0, 'too_few', false, 1]);
  });
});
