import type { Candle } from '../types';

export function hourOfWeekProfile(klines: Candle[]) {
  const totals = Array.from({ length: 168 }, () => ({ sum: 0, count: 0 }));
  let total = 0, count = 0;
  for (const k of klines) {
    if (!Number.isFinite(k.t) || !(k.o > 0) || !(k.h >= k.l)) continue;
    const ratio = (k.h - k.l) / k.o;
    const slot = totals[utcHourOfWeek(k.t)]!;
    slot.sum += ratio;
    slot.count++;
    total += ratio;
    count++;
  }
  const mean = total / count;
  return totals.map(({ sum, count }) => count && mean > 0 ? sum / count / mean : 1);
}

export function utcHourOfWeek(ms: number) {
  const date = new Date(ms);
  return ((date.getUTCDay() + 6) % 7) * 24 + date.getUTCHours();
}

export const sessionLabel = (ratio: number) => ratio < .85 ? 'quiet' : ratio > 1.25 ? 'busy' : 'normal';
