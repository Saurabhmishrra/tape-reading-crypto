import { binFor, binIndex } from '../book/grid';
import type { Coin, GridColumn, VenueId } from '../types';
import type { WorkerOut } from '../worker/protocol';

/** The demo's ladder snapshot. Stamped with the current time: the ladder panel treats an old `t` as stale. */
export function demoLadder(col: GridColumn, px: number, coin: Coin, venue: VenueId | 'all'): Extract<WorkerOut, { kind: 'ladder' }> {
  const bin = binFor(coin), base = binIndex(px, bin) - 40, p0 = base * bin;
  const bids = new Array<number>(81).fill(0), asks = new Array<number>(81).fill(0);
  for (const [cells, out] of [[col.bids, bids], [col.asks, asks]] as const) {
    for (let i = 0; i < cells.length; i++) {
      const k = binIndex(col.p0 + i * col.bin, bin) - base;
      if (cells[i]! > 0 && k >= 0 && k < 81) out[k]! += cells[i]!;
    }
  }
  const split = (usd: number) => usd > 0 ? {
    top: [.55, .24, .12, .06, .03].map(f => [usd * f, -1] as [number, number]), rest: 0,
  } : null;
  const orders = { lo: 0, bids: bids.map(split), asks: asks.map(split) };
  return { orders, kind: 'ladder', coin, venue, t: Date.now(), p0, bin, bids, asks,
    tradedBuy: new Array<number>(81).fill(0), tradedSell: new Array<number>(81).fill(0) };
}
