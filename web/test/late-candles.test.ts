import { describe, expect, it } from 'vitest';
import { CandleBuilder } from '../src/engine/candles';

const T = 1_700_000_040_000; // a minute boundary (divisible by 60 000 and 5 000)
const feed = (b: CandleBuilder, ticks: [number, number, number][]) => ticks.forEach(([dt, px, usd]) => b.onTick(T + dt, px, usd));

describe('late ticks in CandleBuilder', () => {
  it('puts a late tick into the previous 1-minute bar', () => {
    const b = new CandleBuilder();
    feed(b, [[59_000, 100, 10], [60_100, 101, 20], [59_900, 95, 30]]);
    expect(b.raw()[0]).toEqual({ t: T, o: 100, h: 100, l: 95, c: 95, v: 40 });
    expect(b.raw()[1]).toEqual({ t: T + 60_000, o: 101, h: 101, l: 101, c: 101, v: 20 });
  });
  it('puts a late tick into the previous 5-second bar, and creates it in order when empty', () => {
    const b = new CandleBuilder(5_000, 180);
    feed(b, [[4_000, 100, 10], [5_100, 101, 20], [4_900, 99, 5], [10_200, 102, 1], [9_500, 103, 7]]);
    const bars = b.raw();
    expect(bars.map(c => c.t - T)).toEqual([0, 5_000, 10_000]);
    expect(bars[0]).toEqual({ t: T, o: 100, h: 100, l: 99, c: 99, v: 15 });
    expect(bars[1]).toMatchObject({ o: 101, c: 103, h: 103, v: 27 }); // 9.5 s lands in the 5 s bar and closes it
    expect(bars[2]).toMatchObject({ o: 102, v: 1 });
  });
  it('inserts a missing bucket in time order', () => {
    const b = new CandleBuilder(5_000, 180);
    feed(b, [[1_000, 100, 1], [11_000, 102, 1], [7_000, 101, 4]]);
    expect(b.raw().map(c => [c.t - T, c.c])).toEqual([[0, 100], [5_000, 101], [10_000, 102]]);
  });
  it('takes the open from the earliest exchange time in a bucket', () => {
    const b = new CandleBuilder();
    feed(b, [[1_500, 105, 10], [1_000, 100, 15], [1_200, 102, 1]]);
    expect(b.raw()[0]).toMatchObject({ o: 100, c: 105, h: 105, l: 100, v: 26 });
  });
  it('takes the close from the latest exchange time in a bucket, per bucket', () => {
    const b = new CandleBuilder(5_000, 180);
    feed(b, [[4_500, 110, 1], [6_000, 120, 1], [4_100, 90, 1], [4_500, 111, 1]]);
    expect(b.raw()[0]).toMatchObject({ o: 90, c: 111, h: 111, l: 90 }); // ties go to the later arrival
    expect(b.raw()[1]).toMatchObject({ o: 120, c: 120 });
  });
  it('never changes a seeded closed bar', () => {
    const b = new CandleBuilder();
    const seeded = { t: T, o: 1, h: 9, l: 0.5, c: 2, v: 1000 };
    b.seed([seeded], T + 120_000);
    feed(b, [[60_100, 101, 20], [59_900, 95, 30]]);
    expect(b.raw()[0]).toEqual({ t: T, o: 1, h: 9, l: 0.5, c: 2, v: 1000 });
    expect(b.raw()[1]).toMatchObject({ t: T + 60_000, v: 20 });
  });
  it('ignores a tick older than the correctable window', () => {
    const b = new CandleBuilder(5_000, 180);
    feed(b, [[4_000, 100, 10], [30_000, 101, 1], [4_500, 50, 99]]);
    expect(b.raw()[0]).toEqual({ t: T, o: 100, h: 100, l: 100, c: 100, v: 10 });
    expect(b.raw()).toHaveLength(2);
  });
  it('keeps its span bookkeeping bounded', () => {
    const b = new CandleBuilder(5_000, 180);
    for (let i = 0; i < 2000; i++) b.onTick(T + i * 5_000, 100, 1);
    expect((b as unknown as { spans: Map<number, unknown> }).spans.size).toBeLessThanOrEqual(5);
  });
});
