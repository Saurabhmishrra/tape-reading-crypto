// Run in web/ with: npm test -- --run test/qc-load.test.ts
import { expect, it } from 'vitest';
import { VENUES } from '../src/config';
import { TradeGate } from '../src/engine/freshness';
import { LaneBuckets } from '../src/engine/lanes';
import { CvdSeries } from '../src/data/cvd';
import type { Trade } from '../src/types';

it('conserves taker volume across a 12-venue burst, duplicates, late trades and a timer stall', () => {
  const t0 = 1_800_000_000_000;
  let now = t0;
  const lanes = new LaneBuckets(() => now);
  const gate = new TradeGate();
  const cvd = new CvdSeries();
  const expected = VENUES.map(() => [0, 0]);
  const totals = VENUES.map(() => [0, 0]);
  let accepted = 0, duplicate = 0, late = 0, maxBuckets = 0;
  function drain() {
    const chunk = lanes.drain(now);
    maxBuckets = Math.max(maxBuckets, chunk.n);
    cvd.addLanes(chunk, VENUES.map(v => v.kind));
    for (let i = 0; i < chunk.n; i++) {
      VENUES.forEach((_venue,v) => {
        const idx = i * VENUES.length + v;
        totals[v]![0]! += chunk.buy[idx]!;
        totals[v]![1]! += chunk.sell[idx]!;
      });
    }
  }
  for (let i=0; i<240_000; i++) {
    now = t0 + Math.floor(i/20);
    const v = i % VENUES.length;
    const side = Math.floor(i / VENUES.length) % 3 ? 'buy' : 'sell';
    const usd = 5 + i % 15;
    const trade: Trade = { coin:'BTC', venue:VENUES[v]!.id, id:String(Math.floor(i/VENUES.length)+1),
      t: now, px: 50_000, usd, side };
    if (!gate.inspect(trade,now).drop) {
      accepted++;
      lanes.add(trade);
      expected[v]![side === 'buy' ? 0 : 1]! += usd;
    }
    if (i%4===0 && gate.inspect(trade,now).drop==='duplicate') duplicate++;
    if (i%20===0 && gate.inspect({...trade,t:now-11_000},now).drop==='late') late++;
    // Five simulated seconds without a drain, while fresh trades continue arriving.
    if (i%5000===0 && (i<60_000 || i>=160_000)) drain();
  }
  now = t0 + 12_000;
  drain();
  expect({accepted,duplicate,late}).toEqual({accepted:240_000,duplicate:60_000,late:12_000});
  expect(totals).toEqual(expected);
  expect(maxBuckets).toBeLessThanOrEqual(8);
  const lines = cvd.lines(t0,t0+15_000,now);
  for (const kind of ['perp','spot'] as const) {
    const net = VENUES.reduce((s,venue,v) => s + (venue.kind === kind ? expected[v]![0]! - expected[v]![1]! : 0),0);
    expect(lines[kind].filter(p => p !== null).at(-1)?.v).toBe(net);
  }
});
