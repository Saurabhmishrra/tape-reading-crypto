import type { Level } from '../types';

export const priceDigits = (value: number) => Math.max(2, Math.min(14, 3 - Math.floor(Math.log10(Math.abs(value) || 1))));
// Reuse the bounded set of precisions across the chart, ladder and tape.
const priceFormats = new Map<number, Intl.NumberFormat>();
export function formatPrice(value: number, minimum: 0 | 1 | 2): string {
  const maximum = minimum === 0 ? 0 : priceDigits(value);
  const key = minimum * 16 + maximum;
  let format = priceFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: minimum, maximumFractionDigits: maximum });
    priceFormats.set(key, format);
  }
  return format.format(value);
}
export const fullPrice = (value: number) => formatPrice(value, 1);

export function ladderRows<T extends Level>(levels: T[], price: number) {
  return levels.map(level => ({ ...level, distBps: (level.price - price) / price * 10_000 }))
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
}
