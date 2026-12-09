import type { CvdSeries } from '../data/cvd';

/** JSON the browser's decodeSharedCvd accepts. Flow is rounded to whole USD to keep the payload small. */
export function cvdPayload(coin: string, series: CvdSeries): string {
  const s = series.toJSON() as { bucketMs: number; keys: number[]; perp: number[]; spot: number[]; breaks: number[] };
  return JSON.stringify({
    version: 1, market: coin, bucketMs: s.bucketMs, keys: s.keys, perp: s.perp.map(Math.round), spot: s.spot.map(Math.round),
    breaks: s.breaks, end: series.endT() ?? 0,
  });
}
