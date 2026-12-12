// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { readBehaviour, readCoverage, rate, type Reactions } from '../src/data/behaviour';
import { describeReactions, mountBehaviour } from '../src/ui/lab/behaviour';
import { createStore } from '../src/app/state';
import type { GradedLevel } from '../src/ui/map/renderer';
import type { LevelsFile } from '../src/types';
import { fetchKlines, longerCandles } from '../src/engine/candles';

const summary = (k: number): Reactions => {
  const item: Reactions['moves']['held'] = { median_min: 1, horizons: { '1': [1, 22, 4], '5': [1, 32, 7], '15': [0, null, null] } };
  return { n: 10*k, front: 4*k, held: 2*k, broken: 2*k, later: k, touched_first: 5*k, reclaim_n: 2*k,
    reclaimed: k, ambiguous: k, ordered: 0, hold_range: [6*k,7*k],
    moves: { front: item, held: item, broken: item, reclaimed: item } };
};
const row = { coin: 'BTC', type: 'round' as const, scope: null, side: '*' as const, real: summary(1), control: summary(3) };

it('shows denominators for touches, unresolved approaches and the subset of mature breaks', () => {
  expect(rate(row.real, 'held', false).pct).toBe(20);
  expect(rate(row.real, 'held', true).pct).toBe(40);
  expect(rate(row.real, 'none', true).value).toBe(1);
  expect(rate(row.real, 'reclaimed', false).pct).toBe(50);
  expect(rate({ ...row.real, reclaim_n: 0, reclaimed: 0 }, 'reclaimed', false).pct).toBeNull();
  const [rates, moves] = describeReactions(row, true, '5');
  expect(rates!.textContent).not.toContain('Front-run');
  expect(rates!.textContent).toContain('40.0%  (2/5)');
  expect(moves!.textContent).toContain('32 / 7');
});
it('ignores incomplete groups or bad additions to a remote bundle', () => {
  expect(readBehaviour([row, null, { ...row, real: {} }, { ...row, control: summary(1) }])).toEqual([row]);
  expect(readCoverage({ BTC: { holders: 3, checked: 5 }, ETH: { holders: 3, checked: 1, oldest_ms: 900001 } })).toEqual({});
});
it('can inspect an expired observation without offering replay or a fresh grade', () => {
  const store = createStore('ETH');
  const l: GradedLevel = { coin: 'ETH', id: 'liq', type: 'liq_cluster', scope: 'everyone', price: 100, lo: 99, hi: 101,
    far: 99, side: 'support', name: null, usd: 1000, source: 'hyperliquid', grade: { state: 'holds', source: 'live', d: 2, n: 20 } };
  const coin = { price: 101, levels: [l], coverage: { map_usd: 0, oi_usd: 0, share: 0 } };
  const levels: LevelsFile = { version: 1, generated_ms: Date.now(), snapshot_ms: Date.now() - 910000,
    coins: { ETH: coin, BTC: { ...coin, levels: [] } } };
  store.set({ remote: { levels, state: 'ok', meta: null, scorecard: null }, lastPx: 101 });
  const host = document.createElement('div');
  mountBehaviour(host, store, false, () => {}).pin(l);
  expect(host.textContent).toContain('Grade withheld');
  expect(host.textContent).toContain('-99.0 bp');
  expect(host.querySelector('button')!.hidden).toBe(true);
});
it('rejects an interior missing minute and keeps complete buckets and the live tail', () => {
  const bars = [0,1,2,3,4,5,7,8,9,10,11].map(i => ({t: i * 60000, h: 2, l: 1, o: 1, c: 2, v: 1}));
  expect(longerCandles(bars, 300000).map(b => [b.t, b.v])).toEqual([[0,5], [600000,2]]);
});
it('paginates a full day without delaying the first 300 candles', async () => {
  const sizes: number[] = [];
  let fast = 0;
  const fake = async (url: string) => {
    const query = new URL(url).searchParams, n = Number(query.get('limit'));
    const last = query.has('endTime') ? Math.floor(Number(query.get('endTime')) / 60000) : 1440;
    sizes.push(n);
    return new Response(JSON.stringify(Array.from({length: n}, (_, i) => [(last-n+i+1)*60000,1,2,1,2,0,0,10])));
  };
  const all = await fetchKlines('BTC', '1m', 1440, true, fake as typeof fetch, bars => { fast = bars.length; });
  expect(fast).toBe(300);
  expect(sizes).toEqual([300,1000,140]);
  expect(new Set(all.map(b => b.t)).size).toBe(1440);
});
