import type { CvdSeries } from '../data/cvd';
import { decodeSharedCvd } from '../data/sharedCvd';

const KEEP_MS = 8 * 3_600_000;

const clean = (v: number) => (Number.isFinite(v) && Math.abs(v) <= 1e12 ? Math.round(v) : 0);

/** JSON the browser's decodeSharedCvd accepts. Flow is rounded to whole USD to keep the payload small; a value that is not finite or beyond 1e12 is written as 0 so one bad bucket cannot make the whole series rejected. */
export function cvdPayload(coin: string, series: CvdSeries): string {
  const s = series.toJSON();
  return JSON.stringify({
    version: 1, market: coin, bucketMs: s.bucketMs, keys: s.keys, perp: s.perp.map(clean), spot: s.spot.map(clean),
    coverage: s.coverage, breaks: s.breaks, end: series.endT() ?? 0,
  });
}

/**
 * Rebuilds a series from a saved file after downtime: keys older than now - 8 h are dropped (with their values and
 * breaks) before the strict decode. Returns null, and says why through `why`, for an empty, too old or invalid file.
 */
export function restoreCvdText(text: string, coin: string, now: number, why: (reason: string) => void = () => {}): CvdSeries | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const { keys, perp, spot, breaks } = o;
    if (!Array.isArray(keys) || !Array.isArray(perp) || !Array.isArray(spot) || !Array.isArray(breaks)
      || perp.length !== keys.length || spot.length !== keys.length) throw new Error('Invalid CVD history');
    const coverage = o.coverage;
    if (coverage !== undefined && (!Array.isArray(coverage) || coverage.length !== keys.length)) throw new Error('Invalid CVD coverage');
    const cutoff = now - KEEP_MS;
    let first = 0;
    while (first < keys.length && typeof keys[first] === 'number' && keys[first] < cutoff) first++;
    if (first >= keys.length) { why(keys.length ? 'too old (newest key is older than 8 h)' : 'empty'); return null; }
    const kept = new Set<number>(keys.slice(first));
    const series = decodeSharedCvd({ ...o, keys: keys.slice(first), perp: perp.slice(first), spot: spot.slice(first),
      coverage: coverage?.slice(first), breaks: breaks.filter(k => kept.has(k)) }, coin as never, now);
    return series;
  } catch (error) {
    why(`invalid (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}
