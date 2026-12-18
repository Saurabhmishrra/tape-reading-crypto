import { expect, it } from 'vitest';
import { queuesAt, queueStats } from '../src/engine/queue';
import { VenueBook } from '../src/book/venueBook';
import { demoFlow } from '../src/dev/demoFlow';
import { synthetic } from '../src/dev/synthetic';

it('keeps venue, price, side and bin boundaries separate', () => {
  const books = (['bybit_perp', 'okx_perp'] as const).map(venue => {
    const b = new VenueBook(venue);
    b.apply({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1,
      bids: [[99_999, 1], [99_990, 2], [99_989, 1]], asks: [[100_000, 3]] });
    return b;
  });
  const rows = queuesAt(books, 'BTC', 'bid', 99_990);
  expect(rows.map(q => [q.price, q.venue])).toEqual([[99999, 'bybit_perp'], [99999, 'okx_perp'],
    [99990, 'bybit_perp'], [99990, 'okx_perp']]);
  expect(rows[2]!.usd).toEqual([199980]);
  expect(queuesAt(books, 'BTC', 'ask', 99_990)).toEqual([]);
});
it('groups sizes without sorting the inferred queue and handles small samples', () => {
  expect(queueStats([])).toBeNull();
  expect(queueStats([7, 7])?.groups).toEqual(['Equal', 'Equal']);
  expect(queueStats([8, 2])?.groups).toEqual(['Large', 'Small']);
  const usd = [100, 1, 50, 2, 51, 102];
  expect(queueStats(usd)).toEqual({ total: 306, mean: 51, median: 50.5, max: 102,
    groups: ['Large', 'Small', 'Medium', 'Small', 'Medium', 'Large'] });
  expect(usd[0]).toBe(100);
});
it('uses only the supplied demo interval for both flow lanes and simulated interest', () => {
  const candles = synthetic(1).candles.slice(0, 7);
  const flow = demoFlow(candles, 'BTC');
  for (const lane of [flow.perp, flow.spot, flow.oi.history]) expect(lane.map(p => p.t)).toEqual(candles.map(c => c.t));
  expect(flow.table.total).toBeGreaterThan(0);
  expect(flow.table.cells.map(c => c.name)).toEqual(['Sim 1', 'Sim 2', 'Sim 3']);
});
