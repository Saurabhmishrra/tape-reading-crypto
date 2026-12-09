import { describe, expect, it } from 'vitest';
import { binIndex } from '../src/book/grid';
import { ladderBins, TradedRing, LADDER_SIZE } from '../src/engine/ladder';
import { rememberMarket } from '../src/data/markets';
import { VenueBook } from '../src/book/venueBook';

const NOW = 1_700_000_000_000;

describe('shared price-to-row rule', () => {
  it('lands exact decimal prices on their own row', () => {
    for (const bin of [0.05, 0.01, 0.001, 0.5, 10]) {
      for (let n = 1; n < 4000; n += 7) expect(binIndex(Number((n * bin).toFixed(6)), bin)).toBe(n);
    }
  });
  it.each([
    ['SOL', 151.33, [0.05]],
    ['ADA', 0.4533, [0.0001, 0.0001]],
  ])('keeps resting size, traded size and the label together for %s', (coin, mid) => {
    rememberMarket({ coin: coin as never, price: mid as number, feeds: {}, oi: {}, oi_usd: 1e8 });
    const probe = ladderBins([], coin as never, mid as number);
    const bin = probe.bin;
    const base = Math.round(probe.p0 / bin);
    // Exact decimal prices a few rows either side of mid, including across a recentre.
    for (const shift of [0, 3, 17]) {
      const m = Number(((base + 40 + shift) * bin + bin / 2).toFixed(8));
      for (let off = -12; off <= 12; off++) {
        const px = Number(((base + 40 + shift + off) * bin).toFixed(8));
        if (px >= m) continue;
        const held = new VenueBook('okx_perp');
        held.apply({ venue: 'okx_perp', kind: 'snapshot', coin: coin as never, t: NOW, seq: 1,
          bids: [[px, 10]], asks: [[Number((m + bin).toFixed(8)), 5]] });
        const ladder = ladderBins([held], coin as never, m);
        const ring = new TradedRing(ladder.bin, () => NOW);
        ring.add({ venue: 'okx_perp', coin: coin as never, t: NOW, side: 'sell', px, usd: px });
        const sell = ring.window('all', ladder.p0, NOW).tradedSell;
        const rest = ladder.bids.findIndex(v => v > 0);
        expect(rest).toBeGreaterThanOrEqual(0);
        expect(sell.findIndex(v => v > 0)).toBe(rest);
        expect(Number((ladder.p0 + rest * ladder.bin).toFixed(6))).toBeCloseTo(px, 6);
        expect(ladder.bids).toHaveLength(LADDER_SIZE);
      }
    }
  });
});
