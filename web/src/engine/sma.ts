import type { Candle } from '../types';

export const SMA_PERIOD = 20;

/** One value per candle, including its current close. Missing buckets restart the window. */
export function sma20(bars: readonly Candle[], interval: number): Array<number | null> {
  let sum = 0, count = 0;
  return bars.map((bar, i) => {
    if (i > 0 && bar.t - bars[i - 1]!.t !== interval) { sum = 0; count = 0; }
    if (!Number.isFinite(bar.c) || bar.c <= 0) { sum = 0; count = 0; return null; }
    if (count === SMA_PERIOD) sum -= bars[i - SMA_PERIOD]!.c;
    else count++;
    sum += bar.c;
    return count === SMA_PERIOD ? sum / SMA_PERIOD : null;
  });
}
