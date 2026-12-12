import { describe, expect, it } from 'vitest';
import * as hl from '../src/feeds/hyperliquid';
import type { Trade } from '../src/types';

const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40);
const ZERO = '0x' + '0'.repeat(64);
const H1 = '0x' + '1'.repeat(64), H2 = '0x' + '2'.repeat(64);
const fill = (o: Partial<{ side: string; px: string; sz: string; time: number; tid: number; hash: string; users: string[]; coin: string }>) =>
  ({ coin: 'BTC', side: 'B', px: '50000', sz: '1', time: 1_000, tid: 1, hash: H1, users: [A, B], ...o });
const parse = (data: unknown[]) => hl.parse(JSON.stringify({ channel: 'trades', data }), { coin: 'BTC' }) as Trade[];

describe('Hyperliquid prints by taker order', () => {
  it('merges the fills of one market order into one print at the average price', () => {
    const out = parse([
      fill({ px: '50000', sz: '2', tid: 11 }),
      fill({ px: '50010', sz: '1', tid: 12, users: [A, C] }),
      fill({ px: '50020', sz: '1', tid: 13 }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ venue: 'hyperliquid_perp', side: 'buy', t: 1_000, id: '1000:11' });
    expect(out[0]!.usd).toBeCloseTo(50000 * 2 + 50010 + 50020, 6);
    expect(out[0]!.px).toBeCloseTo((50000 * 2 + 50010 + 50020) / 4, 6);
  });

  it('keeps different orders and opposite sides apart', () => {
    const out = parse([
      fill({ hash: H1, tid: 1 }), fill({ hash: H2, tid: 2 }), fill({ hash: H1, side: 'A', users: [B, A], tid: 3 }),
    ]);
    expect(out.map(t => `${t.side}:${t.id}`)).toEqual(['buy:1000:1', 'buy:1000:2', 'sell:1000:3']);
  });

  it('merges blank-hash fills (TWAP slices, liquidations) by taker wallet and time, not all together', () => {
    const out = parse([
      fill({ hash: ZERO, side: 'A', users: [B, A], tid: 1 }),
      fill({ hash: ZERO, side: 'A', users: [C, A], tid: 2 }), // same seller A: one slice
      fill({ hash: ZERO, side: 'A', users: [A, C], tid: 3 }), // a different seller (C)
      fill({ hash: ZERO, side: 'A', users: [B, A], tid: 4, time: 31_000 }), // A's next slice
    ]);
    expect(out.map(t => [t.id, Math.round(t.usd)])).toEqual([['1000:1', 100_000], ['1000:3', 50_000], ['31000:4', 50_000]]);
  });

  it('skips other coins and broken fills, and keeps fills without wallets separate', () => {
    const out = parse([
      fill({ coin: 'ETH' }), fill({ px: 'x' }), fill({ sz: '0' }), fill({ side: 'X' }),
      { coin: 'BTC', side: 'B', px: '50000', sz: '1', time: 1_000, tid: 7 },
      { coin: 'BTC', side: 'B', px: '50000', sz: '1', time: 1_000, tid: 8 },
    ]);
    expect(out.map(t => t.id)).toEqual(['1000:7', '1000:8']);
  });
});
