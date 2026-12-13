import { binFor } from '../book/grid';
import type { Coin, GridColumn } from '../types';
import { DEPTH_HISTORY_MS } from './heatHistory';

const base = import.meta.env.VITE_DEPTH_BASE;
export const SHARED_DEPTH_COINS = ['BTC', 'ETH'] as const;

function cells(values: unknown): values is number[] {
  return Array.isArray(values) && values.length > 0 && values.length <= 4096 &&
    values.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e14);
}

export function decodeSharedDepth(payload: unknown, coin: Coin, now: number): GridColumn[] {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid depth history');
  const { version, market, columns } = payload as Record<string, unknown>;
  if (version !== 1 || market !== coin || !Array.isArray(columns) || columns.length > DEPTH_HISTORY_MS / 1000 + 1) {
    throw new Error('Invalid depth history');
  }
  const bin = binFor(coin);
  const observed = new Map<number, GridColumn>();
  for (const row of columns) {
    if (!Array.isArray(row) || row.length !== 5) continue;
    const [t, p0, archivedVenues, bids, asks] = row;
    if (!Number.isSafeInteger(t) || t % 1000 !== 0 || t < now - DEPTH_HISTORY_MS || t > now ||
        !Number.isFinite(p0) || p0 < 0 || p0 % bin !== 0 ||
        !Number.isInteger(archivedVenues) || archivedVenues < 1 || archivedVenues > 12 ||
        !cells(bids) || !cells(asks) || bids.length !== asks.length) continue;
    observed.set(t, { t, p0, bin, archivedVenues, bids: Float32Array.from(bids), asks: Float32Array.from(asks) });
  }
  return [...observed.values()].sort((a, b) => a.t - b.t);
}

/** Newest window first, with exclusive lower and inclusive upper bounds and no overlapping seconds. */
export function depthWindows(now: number, after: number | null) {
  const first = Math.max(after ?? -Infinity, now - DEPTH_HISTORY_MS);
  const windows = [];
  for (let until = now; until > first;) {
    const start = Math.max(first, until - 300_000);
    windows.push({ after: start, until });
    until = start;
  }
  return windows;
}

/** Exclude seconds already observed locally. Coalesce holes within a page to bound network requests. */
export function missingWindows(now: number, after: number | null, cached: readonly GridColumn[]) {
  const pages = depthWindows(now, after);
  if (!cached.length) return pages;
  const known = new Set(cached.map(c => c.t));
  return pages.flatMap(page => {
    let first = (Math.floor(page.after / 1000) + 1) * 1000;
    let last = Math.floor(page.until / 1000) * 1000;
    while (first <= last && known.has(first)) first += 1000;
    while (last >= first && known.has(last)) last -= 1000;
    return first > last ? [] : [{ after: Math.max(first - 1000, page.after), until: last }];
  });
}

export async function fetchSharedDepth(coin: Coin, after: number | null = null, until: number | null = null, fetchFn = fetch, endpoint = base) {
  if (!endpoint || !SHARED_DEPTH_COINS.some(market => market === coin)) return [];
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${coin}`);
  if (after !== null) url.searchParams.set('after', String(after));
  if (until !== null) url.searchParams.set('until', String(until));
  const response = await fetchFn(url, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Depth history HTTP ${response.status}`);
  return decodeSharedDepth(await response.json(), coin, Date.now());
}

export const BOOK_MINUTES_MS = 24 * 3_600_000;
export const BOOK_MINUTE_STEP = 60_000;
/** A minute of the book: the time average of its 1 s columns, over absolute price bins. `n` = columns averaged. */
export type BookMinute = { t: number; p0: number; bin: number; archivedVenues: number; bids: Float32Array; asks: Float32Array; n: number };

export function decodeBookMinutes(payload: unknown, coin: Coin, now: number): BookMinute[] {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid book minutes');
  const { version, market, step, columns } = payload as Record<string, unknown>;
  if (version !== 1 || market !== coin || step !== BOOK_MINUTE_STEP || !Array.isArray(columns) ||
      columns.length > BOOK_MINUTES_MS / BOOK_MINUTE_STEP + 1) {
    throw new Error('Invalid book minutes');
  }
  const bin = binFor(coin);
  const observed = new Map<number, BookMinute>();
  for (const row of columns) {
    if (!Array.isArray(row) || row.length !== 6) continue;
    const [t, p0, archivedVenues, bids, asks, n] = row;
    if (!Number.isSafeInteger(t) || t % BOOK_MINUTE_STEP !== 0 || t < now - BOOK_MINUTES_MS || t > now ||
        !Number.isFinite(p0) || p0 < 0 || p0 % bin !== 0 ||
        !Number.isInteger(archivedVenues) || archivedVenues < 1 || archivedVenues > 12 ||
        !Number.isInteger(n) || n < 1 || n > 120 ||
        !cells(bids) || !cells(asks) || bids.length !== asks.length) continue;
    observed.set(t, { t, p0, bin, archivedVenues, bids: Float32Array.from(bids), asks: Float32Array.from(asks), n });
  }
  return [...observed.values()].sort((a, b) => a.t - b.t);
}

/** Newest first: the newest 6 h (what is on screen) before the older 18 h. After the first load, only what is new. */
export function minuteWindows(now: number, after: number | null) {
  if (after !== null) return after < now ? [{ after: Math.max(after, now - BOOK_MINUTES_MS), until: now }] : [];
  const split = now - 6 * 3_600_000;
  return [{ after: split, until: now }, { after: now - BOOK_MINUTES_MS, until: split }];
}

export async function fetchBookMinutes(coin: Coin, after: number | null = null, until: number | null = null, fetchFn = fetch, endpoint = base) {
  if (!endpoint || !SHARED_DEPTH_COINS.some(market => market === coin)) return [];
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${coin}`);
  url.searchParams.set('series', 'book1m');
  if (after !== null) url.searchParams.set('after', String(after));
  if (until !== null) url.searchParams.set('until', String(until));
  const response = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Book minutes HTTP ${response.status}`);
  return decodeBookMinutes(await response.json(), coin, Date.now());
}
