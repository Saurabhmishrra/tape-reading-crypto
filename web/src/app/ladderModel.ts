import type { Level } from '../types';

export const priceDigits = (value: number) => Math.max(2, Math.min(14, 3 - Math.floor(Math.log10(Math.abs(value) || 1))));
export const fullPrice = (value: number) => value.toLocaleString('en-US', {
  minimumFractionDigits: 1, maximumFractionDigits: priceDigits(value),
});

export function ladderRows<T extends Level>(levels: T[], price: number) {
  return levels.map(level => ({ ...level, distBps: (level.price - price) / price * 10_000 }))
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
}
