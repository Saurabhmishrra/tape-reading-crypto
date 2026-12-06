import type { Level } from '../types';

export const fullPrice = (value: number) => value.toLocaleString('en-US', {
  minimumFractionDigits: 1, maximumFractionDigits: 2,
});

export function ladderRows<T extends Level>(levels: T[], price: number) {
  return levels.map(level => ({ ...level, distBps: (level.price - price) / price * 10_000 }))
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
}
