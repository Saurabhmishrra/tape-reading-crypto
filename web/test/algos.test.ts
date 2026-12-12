import { describe, expect, it } from 'vitest';
import { ALGO_USD, AlgoWatch, hlFills, type HlFill } from '../src/engine/algos';

const ZERO = '0x' + '0'.repeat(64);
let n = 0;
const fill = (o: Partial<HlFill> & { t: number }): HlFill => ({
  side: 'buy', px: 100, usd: 20_000, taker: 'T', maker: 'M', blank: false, hash: `0x${++n}`, ...o,
});
const slices = (count: number, gap = 30_000, usd = 20_000, wallet = 'W', side: 'buy' | 'sell' = 'buy', t0 = 1_000_000) =>
  Array.from({ length: count }, (_, i) => fill({ t: t0 + i * gap, usd, taker: wallet, side, blank: true, hash: ZERO }));

describe('TWAP', () => {
  it('qualifies at 3 slices 30 s apart over the floor', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(3));
    const out = w.flush(1_000_000 + 61_000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'twap', wallet: 'W', side: 'buy', count: 3, everyMs: 30_000, live: true, usd: 60_000, t: 1_060_000 });
    expect(out[0]!.id).toBe('twap|W|buy|1000000');
  });
  it('does not qualify with 2 slices, 10 s or irregular gaps, or a small total', () => {
    const cases: HlFill[][] = [
      slices(2), slices(5, 10_000),
      [...slices(1), ...slices(1, 0, 20_000, 'W', 'buy', 1_005_000), ...slices(1, 0, 20_000, 'W', 'buy', 1_080_000)],
      slices(4, 30_000, 5_000),
    ];
    for (const c of cases) {
      const w = new AlgoWatch('BTC');
      w.add(c);
      expect(w.flush(1_200_000)).toEqual([]);
    }
  });
  it('groups fills within 1 s as one slice', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(3).flatMap(f => [f, { ...f, t: f.t + 400 }]));
    expect(w.flush(1_061_000)[0]!.count).toBe(3);
  });
  it('ends with one live:false after 95 s quiet; the next slice is a new run', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(3));
    const first = w.flush(1_061_000)[0]!;
    expect(w.flush(1_100_000)).toEqual([]);
    const end = w.flush(1_060_000 + 96_000);
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({ id: first.id, live: false });
    expect(w.flush(1_300_000)).toEqual([]);
    w.add(slices(3, 30_000, 20_000, 'W', 'buy', 1_400_000));
    const next = w.flush(1_461_000);
    expect(next[0]!.id).toBe('twap|W|buy|1400000');
    expect(next[0]!.id).not.toBe(first.id);
  });
  it('a late slice after the gap ends the old run in add()', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(3));
    w.flush(1_061_000);
    w.add(slices(1, 0, 20_000, 'W', 'buy', 1_300_000));
    const out = w.flush(1_301_000);
    expect(out.map(a => a.live)).toEqual([false]);
  });
});

describe('Slicing', () => {
  const orders = (k: number, taker = 'S', side: 'buy' | 'sell' = 'buy') =>
    Array.from({ length: k }, (_, i) => fill({ t: 2_000_000 + i * 5_000, taker, side, usd: 20_000, maker: `m${i}` }));
  it('5 one-sided orders qualify', () => {
    const w = new AlgoWatch('BTC');
    w.add(orders(5));
    const out = w.flush(2_030_000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'slicing', wallet: 'S', side: 'buy', count: 5, usd: 100_000 });
  });
  it('4 orders do not', () => {
    const w = new AlgoWatch('BTC');
    w.add(orders(4));
    expect(w.flush(2_030_000).filter(a => a.kind === 'slicing')).toEqual([]);
  });
  it('a wallet that also takes the other side does not qualify', () => {
    const w = new AlgoWatch('BTC');
    w.add([...orders(5), fill({ t: 2_025_000, taker: 'S', side: 'sell', usd: 1000, maker: 'z' })]);
    expect(w.flush(2_030_000).filter(a => a.kind === 'slicing')).toEqual([]);
  });
  it('ends after 180 s with one final emit', () => {
    const w = new AlgoWatch('BTC');
    w.add(orders(5));
    w.flush(2_030_000);
    const end = w.flush(2_020_000 + 181_000);
    expect(end.map(a => a.live)).toEqual([false]);
  });
});

describe('Chase', () => {
  // a buying maker filled by selling takers at rising prices
  const chase = (prices: number[], o: Partial<HlFill> = {}) => prices.map((px, i) =>
    fill({ t: 3_000_000 + i * 10_000, side: 'sell', px, usd: 12_000, maker: 'C', taker: `t${i}`, ...o }));
  it('a rising bid qualifies', () => {
    const w = new AlgoWatch('BTC');
    w.add(chase([100, 100.02, 100.04, 100.06, 100.08]));
    const out = w.flush(3_050_000).filter(a => a.kind === 'chase');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ wallet: 'C', side: 'buy', count: 5, firstPx: 100, lastPx: 100.08 });
  });
  it('a falling ask qualifies', () => {
    const w = new AlgoWatch('BTC');
    w.add(chase([100, 99.98, 99.96, 99.94, 99.92], { side: 'buy' }));
    const out = w.flush(3_050_000).filter(a => a.kind === 'chase');
    expect(out[0]).toMatchObject({ wallet: 'C', side: 'sell', count: 5 });
  });
  it('wrong way, flat, or too few prices do not', () => {
    for (const [prices, o] of [
      [[100, 99.98, 99.96, 99.94, 99.92], {}],
      [[100, 100, 100, 100, 100], {}],
      [[100, 100, 100.05, 100.05, 100.05], {}],
      [[100, 100.01, 100.02, 100.02, 100.02], {}], // only 2 bps
    ] as [number[], Partial<HlFill>][]) {
      const w = new AlgoWatch('BTC');
      w.add(chase(prices, o));
      expect(w.flush(3_050_000).filter(a => a.kind === 'chase')).toEqual([]);
    }
  });
  it('a maker filled on both sides does not qualify', () => {
    const w = new AlgoWatch('BTC');
    w.add([...chase([100, 100.02, 100.04, 100.06, 100.08]),
      fill({ t: 3_020_000, side: 'buy', px: 100.1, maker: 'C', taker: 'x', usd: 5_000 })]);
    expect(w.flush(3_050_000).filter(a => a.kind === 'chase')).toEqual([]);
  });
  it('a maker that also takes the other way does not qualify', () => {
    const w = new AlgoWatch('BTC');
    w.add([...chase([100, 100.02, 100.04, 100.06]), fill({ t: 3_035_000, side: 'sell', px: 100.06, maker: 'q', taker: 'C', usd: 5_000 }),
      ...chase([100.08]).map(f => ({ ...f, t: 3_045_000 }))]);
    // C sold as taker (its side: sell) while chasing a bid
    expect(w.flush(3_050_000).filter(a => a.kind === 'chase' && a.wallet === 'C' && a.side === 'buy')).toEqual([]);
  });
  it('below the floor does not qualify', () => {
    const w = new AlgoWatch('BTC');
    w.add(chase([100, 100.02, 100.04, 100.06, 100.08], { usd: 1_000 }));
    expect(w.flush(3_050_000)).toEqual([]);
  });
});

describe('Emits', () => {
  it('emits on first qualification and then only on change, once per flush', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(3));
    expect(w.flush(1_061_000)).toHaveLength(1);
    expect(w.flush(1_062_000)).toEqual([]);
    w.add(slices(1, 0, 20_000, 'W', 'buy', 1_090_000));
    w.add(slices(1, 0, 20_000, 'W', 'buy', 1_120_000));
    const out = w.flush(1_121_000);
    expect(out).toHaveLength(1);
    expect(out[0]!.count).toBe(5);
    expect(w.flush(1_122_000)).toEqual([]);
  });
  it('unqualified runs that end vanish silently, and reset clears runs', () => {
    const w = new AlgoWatch('BTC');
    w.add(slices(2));
    expect(w.flush(2_000_000)).toEqual([]);
    w.add(slices(3));
    w.reset('ETH');
    expect(w.flush(1_061_000)).toEqual([]);
  });
  it('floors by coin', () => {
    expect(ALGO_USD('BTC')).toBe(50_000);
    expect(ALGO_USD('ETH')).toBe(25_000);
    expect(ALGO_USD('SOL')).toBe(10_000);
  });
});

describe('hlFills', () => {
  const msg = (data: unknown[], channel = 'trades') => JSON.stringify({ channel, data });
  const row = (o: Record<string, unknown> = {}) => ({ coin: 'BTC', side: 'B', px: '47635.0', sz: '0.5', time: 1797072013791, hash: '0xabc', tid: 1, users: ['0xbuyer', '0xseller'], ...o });
  it('maps taker, maker, side and blank', () => {
    const [b, a, z] = hlFills(msg([row(), row({ side: 'A' }), row({ hash: ZERO })]), 'BTC');
    expect(b).toMatchObject({ side: 'buy', taker: '0xbuyer', maker: '0xseller', blank: false, hash: '0xabc', t: 1797072013791, px: 47635, usd: 23817.5 });
    expect(a).toMatchObject({ side: 'sell', taker: '0xseller', maker: '0xbuyer' });
    expect(z!.blank).toBe(true);
  });
  it('applies units to px but not usd', () => {
    const [f] = hlFills(msg([row({ coin: 'kPEPE', px: '0.004', sz: '1000' })]), 'kPEPE', 1000);
    expect(f!.px).toBeCloseTo(0.000004);
    expect(f!.usd).toBeCloseTo(4);
  });
  it('skips malformed rows, other coins and other channels', () => {
    const bad = [row({ coin: 'ETH' }), row({ side: 'X' }), row({ px: 'abc' }), row({ sz: '0' }), row({ time: 'x' }), row({ users: ['a'] }), row({ users: [1, 2] }), null];
    expect(hlFills(msg([...bad, row()]), 'BTC')).toHaveLength(1);
    expect(hlFills(msg([row()], 'book'), 'BTC')).toEqual([]);
    expect(hlFills('not json', 'BTC')).toEqual([]);
    expect(hlFills('{"channel":"trades","data":5}', 'BTC')).toEqual([]);
  });
});
