// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { VENUES } from '../src/config';
import { createStore } from '../src/app/state';
import {
  BUFFER_MS, LaneBuffer, barHeight, laneColumns, laneLabels, netFlowColumns, sweepLabelFlags,
} from '../src/ui/strip/laneModel';
import { TapeStrip, loadStripMode, saveStripMode } from '../src/ui/strip/tapeStrip';

const NV = VENUES.length;
const DT = 250;

/** A message with `n` buckets from `t0`, with `fill(i)` giving [venueIndex, buy, sell] entries. */
function msg(t0: number, n: number, fill: (i: number) => [number, number, number][]) {
  const buy = new Float32Array(n * NV), sell = new Float32Array(n * NV);
  for (let i = 0; i < n; i++) for (const [v, b, s] of fill(i)) { buy[i * NV + v]! += b; sell[i * NV + v]! += s; }
  return { t0, dt: DT, n, buy, sell };
}
const view = (t0: number, t1: number) => ({ t0, t1 });

describe('laneColumns', () => {
  it('puts a bucket in the column that holds its midpoint, under two views', () => {
    const buf = new LaneBuffer();
    const T = 1_000_000_000_000 - (1_000_000_000_000 % DT);
    buf.append(msg(T, 4, i => [[0, 100 * (i + 1), 0]]));
    // 1000 ms across 100 px: 10 ms per px; midpoints are T+125, 375, 625, 875 -> columns 12, 37, 62, 87
    const a = laneColumns(buf, view(T, T + 1000), 100, 'venue');
    const cols = [...a.buy[0]!].flatMap((v, i) => (v ? [[i, v]] : []));
    expect(cols).toEqual([[12, 100], [37, 200], [62, 300], [87, 400]]);
    // Pan: the same data under a view starting 500 ms later, 500 ms over 100 px (5 ms per px)
    const b = laneColumns(buf, view(T + 500, T + 1000), 100, 'venue');
    const cols2 = [...b.buy[0]!].flatMap((v, i) => (v ? [[i, v]] : []));
    expect(cols2).toEqual([[25, 300], [75, 400]]);
  });

  it('sums buckets that share a column and leaves the rest empty', () => {
    const buf = new LaneBuffer();
    const T = 2_000_000_000_000 - (2_000_000_000_000 % DT);
    buf.append(msg(T, 4, () => [[1, 10, 5]]));
    const c = laneColumns(buf, view(T, T + 1000), 2, 'venue'); // 500 ms per column
    expect([...c.buy[1]!]).toEqual([20, 20]);
    expect([...c.sell[1]!]).toEqual([10, 10]);
    expect([...c.buy[0]!]).toEqual([0, 0]);
  });

  it('collapses into perps and spot in market mode', () => {
    const buf = new LaneBuffer();
    const T = 3_000_000_000_000 - (3_000_000_000_000 % DT);
    const perp = VENUES.findIndex(v => v.kind === 'perp'), spot = VENUES.findIndex(v => v.kind === 'spot');
    buf.append(msg(T, 1, () => [[perp, 100, 1], [perp + 1, 50, 2], [spot, 7, 30], [NV - 1, 3, 4]]));
    const c = laneColumns(buf, view(T, T + 250), 1, 'market');
    expect(c.buy).toHaveLength(2);
    expect(c.buy[0]![0]).toBe(150);
    expect(c.sell[0]![0]).toBe(3);
    expect(c.buy[1]![0]).toBe(10);
    expect(c.sell[1]![0]).toBe(34);
    expect(laneLabels('market')).toEqual(['Perps', 'Spot']);
  });

  it('orders lanes perps first, then spot, as in the layout spec', () => {
    expect(laneLabels('venue')).toHaveLength(12);
    expect(VENUES.slice(0, 6).every(v => v.kind === 'perp')).toBe(true);
    expect(VENUES.slice(6).every(v => v.kind === 'spot')).toBe(true);
    expect(VENUES.slice(0, 6).map(v => v.id)).toEqual(
      ['binance_perp', 'bybit_perp', 'okx_perp', 'bitget_perp', 'deribit_perp', 'hyperliquid_perp']);
    expect(VENUES.slice(6).map(v => v.id)).toEqual(
      ['binance_spot', 'bybit_spot', 'okx_spot', 'coinbase_spot', 'kraken_spot', 'bitfinex_spot']);
    expect(laneLabels('venue')).toEqual(VENUES.map(v => v.label));
  });
});

describe('LaneBuffer', () => {
  it('drops buckets older than 30 minutes and stays bounded', () => {
    const buf = new LaneBuffer();
    const T = 4_000_000_000_000 - (4_000_000_000_000 % DT);
    buf.append(msg(T, 4, () => [[0, 1, 0]]));
    expect(buf.size()).toBe(4);
    const later = T + BUFFER_MS + 60_000;
    buf.append(msg(later, 4, () => [[0, 2, 0]]));
    buf.prune(later + 1000);
    expect(buf.size()).toBe(4);
    const c = laneColumns(buf, view(T, later + 1000), 1000, 'venue');
    expect(c.buy[0]!.reduce((a, b) => a + b, 0)).toBe(8);
  });

  it('never holds more than 30 minutes of buckets however much is appended', () => {
    const buf = new LaneBuffer();
    const T = 5_000_000_000_000 - (5_000_000_000_000 % DT);
    for (let k = 0; k < 20; k++) buf.append(msg(T + k * 1000_000, 4000, () => [[0, 1, 1]]));
    expect(buf.size()).toBeLessThanOrEqual(BUFFER_MS / DT);
  });

  it('clears', () => {
    const buf = new LaneBuffer();
    buf.append(msg(6_000_000_000_000, 4, () => [[0, 1, 1]]));
    buf.clear();
    expect(buf.size()).toBe(0);
  });
});

describe('netFlowColumns', () => {
  it('is the cumulative buy minus sell across all lanes', () => {
    const buy = [new Float32Array([5, 0, 3]), new Float32Array([1, 0, 0])];
    const sell = [new Float32Array([0, 2, 0]), new Float32Array([0, 0, 9])];
    expect([...netFlowColumns({ buy, sell })]).toEqual([6, 4, -2]);
  });
});

describe('sweepLabelFlags', () => {
  it('skips a label within 52 px of the last drawn one', () => {
    expect(sweepLabelFlags([10, 40, 62, 63, 115, 116, 170])).toEqual([true, false, false, true, false, true, true]);
  });
  it('compares against the last drawn label, not the last sweep', () => {
    expect(sweepLabelFlags([0, 30, 53])).toEqual([true, false, true]);
  });
});

describe('barHeight', () => {
  it('is log scaled and capped at the lane maximum', () => {
    expect(barHeight(0, 4)).toBe(0);
    expect(barHeight(2e6, 4)).toBeCloseTo(4, 6);
    expect(barHeight(5e8, 4)).toBe(4);
    expect(barHeight(5e3, 4)).toBeCloseTo(4 * Math.log(2) / Math.log(401), 6);
  });
});

describe('TapeStrip', () => {
  const canvas = () => document.createElement('canvas');

  it('buffers lanes messages and clears everything on a coin switch', () => {
    const store = createStore('BTC');
    const strip = new TapeStrip(canvas(), store, new Map() as unknown as Storage);
    const T = 7_000_000_000_000 - (7_000_000_000_000 % DT);
    store.set({ lanes: { kind: 'lanes', coin: 'BTC', ...msg(T, 4, () => [[0, 1, 1]]) } });
    expect(strip.bufferedBuckets()).toBe(4);
    store.setCoin('ETH');
    expect(strip.bufferedBuckets()).toBe(0);
    strip.destroy();
  });
});

describe('TapeStrip coin guard', () => {
  it('ignores a lanes message for another coin', () => {
    const store = createStore('BTC');
    const strip = new TapeStrip(document.createElement('canvas'), store, new Map() as unknown as Storage);
    const T = 8_000_000_000_000 - (8_000_000_000_000 % DT);
    store.set({ lanes: { kind: 'lanes', coin: 'ETH', ...msg(T, 4, () => [[0, 1, 1]]) } });
    expect(strip.bufferedBuckets()).toBe(0);
    strip.destroy();
  });
});

describe('mode persistence', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) } as unknown as Storage;
  };
  it('defaults to venue, saves under trc.strip.mode and restores', () => {
    const s = mem();
    expect(loadStripMode(s)).toBe('venue');
    saveStripMode('market', s);
    expect(s.getItem('trc.strip.mode')).toBe('market');
    expect(loadStripMode(s)).toBe('market');
    s.setItem('trc.strip.mode', 'junk');
    expect(loadStripMode(s)).toBe('venue');
  });
  it('the strip starts in the saved mode and the switch persists a change', () => {
    const s = mem();
    saveStripMode('market', s);
    const strip = new TapeStrip(document.createElement('canvas'), createStore('BTC'), s);
    expect(strip.mode).toBe('market');
    strip.setMode('venue');
    expect(s.getItem('trc.strip.mode')).toBe('venue');
    strip.destroy();
  });
});
