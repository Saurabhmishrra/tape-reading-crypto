import { describe, expect, it } from 'vitest';
import { candleMsFor, mergeCandles } from '../src/engine/candles';
import { sma20 } from '../src/engine/sma';

function candles(n: number, ms: number) {
  return Array.from({ length: n }, (_, i) => ({ t: i * ms, o: i + 2, h: i + 3, l: i, c: i + 1, v: 99 }));
}

describe('SMA 20', () => {
  it.each([5_000, 15_000, 60_000])('averages exactly 20 consecutive closes at %i ms', ms => {
    const bars = candles(21, ms);
    expect(sma20(bars, ms)).toEqual([...Array(19).fill(null), 10.5, 11.5]);
    bars[20]!.c = 41;
    expect(sma20(bars, ms).at(-1)).toBe(12.5);
  });
  it('starts a fresh window after a missing candle or invalid close', () => {
    const bars = candles(65, 5_000);
    bars[42]!.c = NaN;
    const values = sma20(bars.filter((_, i) => i !== 21), 5_000);
    expect(values.slice(21, 40)).toEqual(Array(19).fill(null));
    expect(values[40]).toBe(32.5);
    expect(values.slice(41, 61)).toEqual(Array(20).fill(null));
    expect(values[61]).toBe(53.5);
  });
  it('uses the 15-second merged closes in the 5-minute chart window', () => {
    const ms = candleMsFor(5 * 60_000);
    const bars = mergeCandles(candles(63, 5_000), ms);
    expect(sma20(bars, ms).slice(-2)).toEqual([31.5, 34.5]);
  });
});
