import { describe, expect, it } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import { aggregate } from '../src/book/grid';
import type { BookMsg } from '../src/feeds/types';

const book = (coin: 'BTC' | 'ETH', precision: 'native' | 'rounded', bids: [number, number][], asks: [number, number][] = [],
  venue: 'hyperliquid_perp' | 'bybit_perp' = 'hyperliquid_perp') => {
  const b = new VenueBook(venue, { guess: false });
  const m: BookMsg = { kind: 'snapshot', coin, venue, t: 10, seq: 1, bids, asks, precision } as BookMsg;
  b.apply(m);
  return b;
};
const sum = (a: Float32Array) => a.reduce((x, y) => x + y, 0);
const rowAt = (col: { p0: number; bin: number }, px: number) => Math.floor((px - col.p0) / col.bin);
const filled = (col: { p0: number; bin: number }, a: Float32Array) =>
  [...a].map((v, i) => [col.p0 + i * col.bin, v] as const).filter(([, v]) => v > 0).map(([p]) => Math.round(p));

describe('rounded Hyperliquid buckets are spread over the rows they cover', () => {
  it('a bid bucket at 48,100 fills 48,100..48,190 evenly', () => {
    const col = aggregate([book('BTC', 'rounded', [[48_100, 1_000_000 / 48_100]], [[48_300, 1]])], 'BTC', 48_214, 0);
    const rows = filled(col, col.bids);
    expect(rows).toEqual([48_100, 48_110, 48_120, 48_130, 48_140, 48_150, 48_160, 48_170, 48_180, 48_190]);
    for (const p of rows) expect(col.bids[rowAt(col, p)]).toBeCloseTo(100_000, -1);
    expect(sum(col.bids)).toBeCloseTo(1_000_000, -2);
  });

  it('the innermost bid bucket is clipped at the mid, total kept', () => {
    const col = aggregate([book('BTC', 'rounded', [[48_200, 20]], [[48_300, 1]])], 'BTC', 48_214, 0);
    expect(filled(col, col.bids)).toEqual([48_200, 48_210]);
    const total = 48_200 * 20;
    expect(col.bids[rowAt(col, 48_200)]).toBeCloseTo(total * 10 / 14, -1);
    expect(col.bids[rowAt(col, 48_210)]).toBeCloseTo(total * 4 / 14, -1);
    expect(sum(col.bids)).toBeCloseTo(total, -2);
  });

  it('asks mirror: the bucket at 48,300 covers (48,200, 48,300] clipped at the mid', () => {
    const col = aggregate([book('BTC', 'rounded', [[48_100, 1]], [[48_300, 10]])], 'BTC', 48_214, 0);
    expect(filled(col, col.asks)).toEqual([48_210, 48_220, 48_230, 48_240, 48_250, 48_260, 48_270, 48_280, 48_290]);
    const total = 48_300 * 10;
    expect(col.asks[rowAt(col, 48_210)]).toBeCloseTo(total * 6 / 86, -1);
    expect(col.asks[rowAt(col, 48_290)]).toBeCloseTo(total * 10 / 86, -1);
    expect(sum(col.asks)).toBeCloseTo(total, -2);
  });

  it('step equal to bin splits ETH evenly over two rows', () => {
    const col = aggregate([book('ETH', 'rounded', [[1_500, 4]], [[1_520, 1]])], 'ETH', 1_510.2, 0);
    expect(filled(col, col.bids).map(p => p)).toEqual([1_500, 1_501]);
    expect(col.bids[rowAt(col, 1_500)]).toBeCloseTo(3_000, 0);
    expect(col.bids[rowAt(col, 1_500.5)]).toBeCloseTo(3_000, 0);
  });

  it('a bucket inside one row lands there whole, as before', () => {
    // a 150.1 level with n=4 has step 0.1 < bin 0.5: [150.1, 150.2) sits inside the 150.0 row
    const col = aggregate([book('ETH', 'rounded', [[150.1, 3]], [[152, 1]])], 'ETH', 151, 0);
    expect(filled(col, col.bids)).toEqual([150]);
    expect(col.bids[rowAt(col, 150.1)]).toBeCloseTo(150.1 * 3, 1);
  });

  it('native books and other venues are unchanged, and rounded totals match the single-row total', () => {
    const native = book('BTC', 'native', [[48_100, 2]], [[48_300, 2]]);
    const other = book('BTC', 'native', [[48_100, 2]], [[48_300, 2]], 'bybit_perp');
    const col = aggregate([native, other], 'BTC', 48_214, 0);
    expect(filled(col, col.bids)).toEqual([48_100]);
    expect(filled(col, col.asks)).toEqual([48_300]);
    const mixed = aggregate([native, book('BTC', 'rounded', [[48_000, 3]], [[48_400, 3]])], 'BTC', 48_214, 0);
    expect(sum(mixed.bids)).toBeCloseTo(48_100 * 2 + 48_000 * 3, -2);
    expect(sum(mixed.asks)).toBeCloseTo(48_300 * 2 + 48_400 * 3, -2);
    expect(mixed.bids[rowAt(mixed, 48_100)]).toBeCloseTo(48_100 * 2, -1);
    expect(mixed.bids[rowAt(mixed, 48_000)]).toBeCloseTo(48_000 * 3 / 10, -1);
  });
});
