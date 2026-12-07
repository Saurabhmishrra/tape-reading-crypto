import { describe, expect, it, vi } from 'vitest';
import { createStore, mergeTape, type TapeNote } from '../src/app/state';
import { detectHits } from '../src/app/hits';
import type { GradedLevel } from '../src/ui/map/renderer';
import type { Absorb, Sweep } from '../src/worker/protocol';
import type { Trade } from '../src/types';

const grade = { state: 'random' } as unknown as GradedLevel['grade'];
const level = (price: number, over: Partial<GradedLevel> = {}): GradedLevel => ({
  id: `L${price}`, coin: 'BTC', type: 'stop_cluster', scope: null, side: 'resistance', price, lo: price, hi: price,
  far: null, usd: 2_000_000, name: null, source: 'hyperliquid', grade, ...over,
});
const trade = (over: Partial<Trade> = {}): Trade => ({
  venue: 'binance_perp', coin: 'BTC', t: 1_000_000, px: 45_000, usd: 150_000, side: 'buy', ...over,
});
const sweep = (over: Partial<Sweep> = {}): Sweep => ({
  t: 1_000_000, side: 'sell', usd: 2_000_000, venues: ['binance_perp', 'okx_perp'], pxFrom: 45_010, pxTo: 44_990,
  prints: 6, ...over,
});

describe('detectHits', () => {
  it('a big USDT print at a level is a hit with the taker side', () => {
    const hits = detectHits([trade()], [level(45_000)], 'BTC', []);
    expect(hits).toEqual([{ t: 1_000_000, levelId: 'L45000', px: 45_000, side: 'buy', usd: 150_000, sweep: false, level: level(45_000) }]);
  });
  it('ignores small prints and USD-quoted venues', () => {
    expect(detectHits([trade({ usd: 99_999 })], [level(45_000)], 'BTC', [])).toEqual([]);
    expect(detectHits([trade({ venue: 'coinbase_spot' })], [level(45_000)], 'BTC', [])).toEqual([]);
  });
  it('a sweep through the level is a hit', () => {
    const hits = detectHits([sweep()], [level(45_000)], 'BTC', []);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ levelId: 'L45000', side: 'sell', usd: 2_000_000, sweep: true });
  });
  it('a sweep whose range stops short of the level is not a hit; the tolerance and [lo, hi] extend it', () => {
    const s = sweep({ pxFrom: 44_900, pxTo: 44_990 });
    expect(detectHits([s], [level(45_000)], 'BTC', [])).toHaveLength(0);
    expect(detectHits([s], [level(45_000, { lo: 44_985, hi: 45_020 })], 'BTC', [])).toHaveLength(1);
    expect(detectHits([s], [level(44_995)], 'BTC', [])).toHaveLength(1);
  });
  it('debounces the same level for 20 s, across prints and sweeps', () => {
    const first = detectHits([trade()], [level(45_000)], 'BTC', []);
    expect(detectHits([sweep({ t: 1_019_000 })], [level(45_000)], 'BTC', first)).toEqual([]);
    expect(detectHits([sweep({ t: 1_020_001 })], [level(45_000)], 'BTC', first)).toHaveLength(1);
    expect(detectHits([trade({ t: 1_005_000 }), trade({ t: 1_006_000 })], [level(45_000)], 'BTC', [])).toHaveLength(1);
  });
  it('tolerance edge: bin/2 = $5 on BTC', () => {
    expect(detectHits([trade({ px: 45_005 })], [level(45_000)], 'BTC', [])).toHaveLength(1);
    expect(detectHits([trade({ px: 45_005.5 })], [level(45_000)], 'BTC', [])).toHaveLength(0);
    expect(detectHits([trade({ px: 44_994.5 })], [level(45_000)], 'BTC', [])).toHaveLength(0);
  });
  it('inside [lo, hi] counts even when far from the price', () => {
    expect(detectHits([trade({ px: 45_030 })], [level(45_000, { lo: 44_990, hi: 45_040 })], 'BTC', [])).toHaveLength(1);
  });
  it('ETH uses $50K and a $0.5 bin', () => {
    const eth = level(2_500, { coin: 'ETH', id: 'E1' });
    expect(detectHits([trade({ coin: 'ETH', px: 2_500.25, usd: 50_000 })], [eth], 'ETH', [])).toHaveLength(1);
    expect(detectHits([trade({ coin: 'ETH', px: 2_500.25, usd: 49_999 })], [eth], 'ETH', [])).toHaveLength(0);
    expect(detectHits([trade({ coin: 'ETH', px: 2_500.6, usd: 60_000 })], [eth], 'ETH', [])).toHaveLength(0);
  });
  it('one event hitting two levels gives one hit per level', () => {
    const hits = detectHits([sweep()], [level(45_000), level(44_995, { id: 'B' })], 'BTC', []);
    expect(hits.map(h => h.levelId).sort()).toEqual(['B', 'L45000']);
  });
});

describe('store', () => {
  it('on() fires after set when the value changed by reference, and unsubscribes', () => {
    const store = createStore('BTC');
    const fn = vi.fn();
    const off = store.on('lastPx', fn);
    store.set({ lastPx: 5 });
    store.set({ lastPx: 5 });
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    store.set({ lastPx: 6 });
    expect(fn).toHaveBeenCalledTimes(1);
  });
  describe('pushTape keeps big prints longer', () => {
    const mk = (n: number, usd: number, t0: number, coin: 'BTC' | 'ETH' = 'BTC') =>
      Array.from({ length: n }, (_, i) => trade({ t: t0 + i, usd, coin }));
    it('keeps 120 big prints plus the newest 400 small ones, newest first', () => {
      const store = createStore('BTC');
      store.pushTape(mk(120, 30_000, 0));
      store.pushTape(mk(500, 1_000, 1_000));
      const p = store.get().tapePrints;
      expect(p).toHaveLength(520);
      expect(p.filter(x => x.usd === 30_000)).toHaveLength(120);
      expect(p.filter(x => x.usd === 1_000)).toHaveLength(400);
      expect(p.map(x => x.t)).toEqual([...p.map(x => x.t)].sort((a, b) => b - a));
    });
    it('only the newest 120 big prints survive past the window', () => {
      const store = createStore('BTC');
      store.pushTape(mk(130, 30_000, 0));
      store.pushTape(mk(500, 1_000, 1_000));
      const big = store.get().tapePrints.filter(x => x.usd === 30_000);
      expect(big).toHaveLength(120);
      expect(Math.min(...big.map(x => x.t))).toBe(10);
    });
    it('uses the coin chip: $10K on ETH', () => {
      const store = createStore('ETH');
      store.pushTape([trade({ t: 1, usd: 12_000, coin: 'ETH' }), trade({ t: 2, usd: 9_000, coin: 'ETH' })]);
      store.pushTape(mk(500, 1_000, 1_000, 'ETH'));
      const p = store.get().tapePrints;
      expect(p.some(x => x.usd === 12_000)).toBe(true);
      expect(p.some(x => x.usd === 9_000)).toBe(false);
    });
    it('keeps a big print inside the newest 400 once', () => {
      const store = createStore('BTC');
      store.pushTape([...mk(10, 30_000, 0), ...mk(10, 1_000, 100)]);
      expect(store.get().tapePrints).toHaveLength(20);
    });
  });
  it('pushTape stores kind print even when the feed object carries kind trade', () => {
    const store = createStore('BTC');
    store.pushTape([{ ...trade(), kind: 'trade' } as never]);
    expect(store.get().tapePrints[0]!.kind).toBe('print');
  });
  it('setCoin clears every per-coin field and keeps ladderVenue', () => {
    const store = createStore('BTC');
    store.set({ lastPx: 5, ladderVenue: 'okx_perp', walls: [{}] as never, gradedLevels: [level(1)] });
    store.pushSweeps([sweep()]);
    store.pushAbsorbs([{ t: 1, venue: 'binance_perp', side: 'bid', px: 1, refills: 2, takerUsd: 3 }]);
    store.pushHits([{ t: 1, levelId: 'a', px: 1, side: 'buy', usd: 1, sweep: false, level: level(1) }]);
    store.pushTape([trade()]);
    store.set({ lanes: {} as never, ladder: {} as never, pace: {} as never });
    const epoch = store.get().epoch;
    store.setCoin('ETH');
    const s = store.get();
    expect(s.coin).toBe('ETH');
    expect(s.epoch).toBe(epoch + 1);
    expect([s.sweeps, s.absorbs, s.hits, s.tapePrints, s.tapeNotes, s.walls, s.gradedLevels]).toEqual([[], [], [], [], [], [], []]);
    expect([s.lastPx, s.lanes, s.ladder, s.pace]).toEqual([0, null, null, null]);
    expect(s.ladderVenue).toBe('okx_perp');
  });
  it('caps hold at 200 sweeps / 200 hits / 200 absorbs / 400 prints / 200 notes', () => {
    const store = createStore('BTC');
    store.pushSweeps(Array.from({ length: 250 }, (_, i) => sweep({ t: i })));
    store.pushHits(Array.from({ length: 250 }, (_, i) => ({ t: i, levelId: 'x', px: 1, side: 'buy' as const, usd: 1, sweep: false, level: level(1) })));
    store.pushAbsorbs(Array.from({ length: 250 }, (_, i) => ({ t: i, venue: 'binance_perp' as const, side: 'bid' as const, px: 1, refills: 2, takerUsd: 1 })));
    store.pushTape(Array.from({ length: 500 }, (_, i) => trade({ t: i })));
    const s = store.get();
    expect([s.sweeps.length, s.hits.length, s.absorbs.length, s.tapePrints.length, s.tapeNotes.length]).toEqual([200, 200, 200, 400, 200]);
    expect(s.sweeps.at(-1)!.t).toBe(249);
  });
  it('absorbs upsert by (venue, side, px, t); the tape entry updates in place', () => {
    const store = createStore('BTC');
    const a: Absorb = { t: 10, venue: 'binance_perp', side: 'ask', px: 100, refills: 2, takerUsd: 500_000 };
    store.pushAbsorbs([a]);
    store.pushTape([trade({ t: 20 })]);
    store.pushAbsorbs([{ ...a, refills: 3, takerUsd: 600_000 }]);
    store.pushAbsorbs([{ ...a, t: 11 }]);
    const s = store.get();
    expect(s.absorbs).toHaveLength(2);
    expect(s.absorbs.find(x => x.t === 10)).toMatchObject({ refills: 3, takerUsd: 600_000 });
    const notes = s.tapeNotes.filter((i): i is Extract<TapeNote, { kind: 'absorb' }> => i.kind === 'absorb');
    expect(notes).toHaveLength(2);
    expect(notes.find(n => n.t === 10)!.refills).toBe(3);
    expect(s.tapeNotes.map(i => i.t)).toEqual([11, 10]);
    expect(s.tapePrints.map(i => i.t)).toEqual([20]);
    store.pushAbsorbs([{ ...a, refills: 4 }]);
    expect(store.get().tapeNotes.map(i => i.t)).toEqual([11, 10]);
  });
  it('a flood of prints leaves an earlier sweep note in tapeNotes', () => {
    const store = createStore('BTC');
    store.pushSweeps([sweep({ t: 5 })]);
    for (let k = 0; k < 5; k++) store.pushTape(Array.from({ length: 200 }, (_, i) => trade({ t: 100 + k * 200 + i })));
    expect(store.get().tapePrints).toHaveLength(400);
    expect(store.get().tapeNotes.map(n => n.kind)).toEqual(['sweep']);
  });
  it('mergeTape orders prints and notes newest first and honours the limit', () => {
    const store = createStore('BTC');
    store.pushTape([trade({ t: 30 }), trade({ t: 10 })]);
    store.pushSweeps([sweep({ t: 20 })]);
    const { tapePrints, tapeNotes } = store.get();
    expect(mergeTape(tapePrints, tapeNotes, 10).map(i => `${i.kind}${i.t}`)).toEqual(['print30', 'sweep20', 'print10']);
    expect(mergeTape(tapePrints, tapeNotes, 2).map(i => i.t)).toEqual([30, 20]);
  });
});
