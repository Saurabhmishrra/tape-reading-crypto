import { beforeEach, expect, it, vi } from 'vitest';
import { CHIP_USD, TAPE_LIMITS } from '../src/config';
import { orders } from '../src/feeds/types';
import { freshWalletSnapshot, visibleLevels } from '../src/data/remote';
import type { Trade, Level, LevelsFile } from '../src/types';

const received: Trade[][] = [];
const mapBatches: Trade[][] = [];
const sweeps: unknown[] = [];
beforeEach(() => { received.length = mapBatches.length = sweeps.length = 0; });
vi.stubGlobal('self', { postMessage(m: { kind: string; items: Trade[] }) {
  if (m.kind === 'tape') received.push(m.items);
  if (m.kind === 'prints') mapBatches.push(m.items);
  if (m.kind === 'sweeps') sweeps.push(...m.items);
} });
const { Market } = await import('../src/worker/engine.worker');

it('preserves older large trades once, within the worker cap, across a small-print burst', () => {
  const market = new Market('BTC');
  const now = Date.now();
  const print = (i: number, usd: number) => market['events']([{
    kind: 'trade', venue: 'bybit_perp', coin: 'BTC', id: String(i), t: now, px: 50_000, usd, side: 'sell',
  }]);
  for (let i = 0; i < 130; i++) print(i, CHIP_USD('BTC'));
  for (let i = 130; i < 2_000; i++) print(i, 1);
  print(2000, 125_000);
  market['flush']();
  print(2001, 1);
  market['flush']();
  market.close();
  expect(received.every(b => b.length <= TAPE_LIMITS.tapePrints + TAPE_LIMITS.bigPrints)).toBe(true);
  expect(received.flat().filter(t => t.usd >= CHIP_USD('BTC')).map(t => t.id))
    .toEqual([...Array.from({length: 130}, (_, i) => String(i)), '2000']);
  expect(received.at(-1)!.map(t => t.id)).toEqual(['2001']);
});

it('delivers an all-large burst once to both streams without turning a flat price into a sweep', () => {
  const now = Date.now();
  const market = new Market('BTC', () => now + 1000);
  const ids = Array.from({ length: 3_001 }, (_, i) => String(i + 1));
  for (const id of ids) market['events']([{
    kind: 'trade', venue: 'bybit_perp', coin: 'BTC', id, t: now, px: 50_000, usd: 125_000, side: 'buy',
  }]);
  market['flush']();
  market['flush']();
  market.close();
  expect(received.flat().map(t => t.id)).toEqual(ids);
  expect(mapBatches.flat().map(t => t.id)).toEqual(ids);
  expect(sweeps).toEqual([]);
});

it('distinguishes missing depth values from explicit zero deletions', () => {
  expect(orders([[1, null], [2, '  '], [3, false], [4, []], [5, '0'], [6, 0], [7, '3.5']]))
    .toEqual([[5, 0], [6, 0], [7, 3.5]]);
});

it('expires only wallet clusters at the snapshot boundary, even for a newly published bundle', () => {
  const now = 1_800_000_000_000;
  const snapshot = { snapshot_ms: now - 900_000, generated_ms: now } as LevelsFile;
  const rows = ['liq_cluster', 'forced_flow', 'stop_cluster', 'tp_cluster', 'round', 'pivot', 'stop_pool']
    .map(type => ({ type } as Level));
  expect(visibleLevels(rows, freshWalletSnapshot(snapshot, now))).toEqual(rows);
  expect(visibleLevels(rows, freshWalletSnapshot(snapshot, now + 1))).toEqual(rows.slice(4));
  expect(freshWalletSnapshot(null, now)).toBe(false);
  expect(freshWalletSnapshot({ ...snapshot, snapshot_ms: now + 1 }, now)).toBe(false);
});

it('switches live depth, prints, sweep input and five-minute ladder flow together', () => {
  const now = Date.now(), market = new Market('BTC', () => now);
  const send = vi.spyOn(self, 'postMessage');
  const push = (venue: Trade['venue'], size: number) => {
    market['events']([{ kind: 'snapshot', venue, coin: 'BTC', t: now, seq: 1, bids: [[50000, size]], asks: [[50010, size]] },
      { kind: 'trade', venue, coin: 'BTC', t: now, px: 50000, usd: 150000 * size, side: 'buy' }]);
  };
  market.setScope('spot');
  push('bybit_spot', 1);
  push('bybit_perp', 3);
  market['flush']();
  market['ladder']();
  market['column']();
  expect(received.flat().map(t => t.venue)).toEqual(['bybit_spot']);
  expect(mapBatches.flat().map(t => t.venue)).toEqual(['bybit_spot']);
  const output = send.mock.calls.map(x => x[0]);
  const ladder = output.find(x => x.kind === 'ladder');
  const sum = (v: ArrayLike<number>) => Array.from(v).reduce((a,b) => a+b, 0);
  expect(sum(ladder.tradedBuy)).toBe(150000);
  expect(sum(ladder.bids)).toBe(50000);
  expect(sum(output.find(x => x.kind === 'column').col.bids)).toBe(50000);
  market.setScope('perp');
  market['ladder']();
  expect(sum(send.mock.calls.at(-1)![0].bids)).toBe(150000);
  market.close();
  send.mockRestore();
});
