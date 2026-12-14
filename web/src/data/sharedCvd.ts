import type { Coin } from '../types';
import { CvdSeries, validCoverage } from './cvd';
import { hasArchive } from './sharedDepth';

const base = import.meta.env.VITE_DEPTH_BASE;
const KEEP_MS = 8 * 3_600_000;
const BUCKET_MS = 5000;
const SLACK_MS = 60_000;

function invalid(): never { throw new Error('Invalid CVD history'); }

function amounts(values: unknown): values is number[] {
  return Array.isArray(values) && values.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12);
}

/** Strictly validates a server CVD payload: any bad header, array, key, value or end rejects the whole thing. */
export function decodeSharedCvd(payload: unknown, coin: Coin, now: number): CvdSeries {
  if (!payload || typeof payload !== 'object') return invalid();
  const { version, market, bucketMs, keys, perp, spot, coverage, breaks, end } = payload as Record<string, unknown>;
  if (version !== 1 || market !== coin || bucketMs !== BUCKET_MS) return invalid();
  const max = KEEP_MS / BUCKET_MS + 2;
  if (!Array.isArray(keys) || keys.length > max || !Array.isArray(perp) || !Array.isArray(spot)
    || perp.length !== keys.length || spot.length !== keys.length
    || !Array.isArray(breaks) || breaks.length > max || !amounts(perp) || !amounts(spot)) return invalid();
  if (coverage !== undefined && !validCoverage(coverage, keys.length)) return invalid();
  let prev = -Infinity;
  for (const key of keys) {
    if (!Number.isSafeInteger(key) || key % BUCKET_MS !== 0 || key <= prev
      || key < now - KEEP_MS - SLACK_MS || key > now + SLACK_MS) return invalid();
    prev = key;
  }
  if (typeof end !== 'number' || !Number.isFinite(end) || (keys.length > 0 && end < prev)
    || end > now + SLACK_MS || (keys.length > 0 && end > prev + BUCKET_MS)) return invalid();
  const known = new Set<number>(keys);
  return CvdSeries.fromJSON({ bucketMs: BUCKET_MS, keys, perp, spot, coverage, breaks: breaks.filter(k => known.has(k)), end });
}

export async function fetchSharedCvd(coin: Coin, fetchFn = fetch, endpoint = base): Promise<CvdSeries | null> {
  if (!endpoint || !hasArchive(coin)) return null;
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${coin}`);
  url.searchParams.set('series', 'cvd');
  const response = await fetchFn(url, { signal: AbortSignal.timeout(12_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`CVD history HTTP ${response.status}`);
  return decodeSharedCvd(await response.json(), coin, Date.now());
}
