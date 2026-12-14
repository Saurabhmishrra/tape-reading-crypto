import type { Coin, Liq, Trade, VenueId } from '../types';

export type Channels = 'all' | 'books' | 'trades';
export type Order = [price: number, size: number];
export interface BookMsg {
  kind: 'snapshot' | 'delta';
  venue: VenueId;
  coin: Coin;
  t: number;
  bids: Order[];
  asks: Order[];
  /** Never advance a sequence over a partially decoded frame. */
  invalidDepth?: true;
  /** Standalone top-of-book snapshots, never mixed with incremental depth. */
  partialBook?: true;
  seq?: number;
  prevSeq?: number;
  firstSeq?: number;
  timestamp?: 'receipt';
  source?: 'rest';
  precision?: 'native' | 'rounded';
  checksum?: { expected: number; bids: string[]; asks: string[] };
  /** Real number of orders at each price (Hyperliquid l2Book, native precision only). */
  counts?: { bids: Map<number, number>; asks: Map<number, number> };
}
export type FeedEvent = BookMsg | ({ kind: 'trade' } & Trade) | ({ kind: 'liquidation' } & Liq);

// The adapters are the boundary for loosely typed vendor JSON.
export type Wire = Record<string, any>;

export function decode(raw: string): Wire | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Wire : null;
  } catch {
    return null;
  }
}

/** Wire numbers may be decimal strings. Missing values must never become a zero-size delete. */
export function bookNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

export function orders(value: unknown, scale = 1): Order[] {
  if (!Array.isArray(value) || !positive(scale)) return [];
  const out: Order[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    const price = bookNumber(row[0]), size = bookNumber(row[1]) * scale;
    if (positive(price) && Number.isFinite(size) && size >= 0) out.push([price, size]);
  }
  return out;
}

export function bookSides(rawBids: unknown, rawAsks: unknown, scale = 1,
    bids = orders(rawBids, scale), asks = orders(rawAsks, scale)) {
  const valid = Array.isArray(rawBids) && Array.isArray(rawAsks) &&
    bids.length === rawBids.length && asks.length === rawAsks.length;
  return valid ? { bids, asks } : { bids, asks, invalidDepth: true as const };
}

export const positive = (value: number) => Number.isFinite(value) && value > 0;

export function trade(venue: VenueId, coin: Coin, t: number, px: number, size: number, side: Trade['side'], id?: unknown): FeedEvent[] {
  const usd = px * size;
  if (!positive(t) || !positive(px) || !positive(usd)) return [];
  const key = typeof id === 'string' && id.length || typeof id === 'number' && Number.isSafeInteger(id)
    ? String(id) : undefined;
  return [{ kind: 'trade', venue, coin, t, px, usd, side, ...(key === undefined ? {} : { id: key }) }];
}

export function liq(venue: VenueId, coin: Coin, t: number, px: number, size: number, side: Liq['side']): FeedEvent[] {
  const usd = px * size;
  return positive(t) && positive(px) && positive(usd) ? [{ kind: 'liquidation', venue, coin, t, px, usd, side }] : [];
}

export async function jsonAt(url: string, request: RequestInit = {}): Promise<Wire> {
  const response = await fetch(url, { ...request, signal: request.signal ?? AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<Wire>;
}
