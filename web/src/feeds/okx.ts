// Adapted from tape_reader/normalize.py and tape_reader/feeds.py
import type { Coin } from '../types';
import { bookSides, decode, jsonAt, liq, positive, trade, type BookMsg, type Channels, type FeedEvent, type Wire } from './types';

export type OkxVenue = 'okx_perp' | 'okx_spot';
const instrument = (coin: Coin, venue: OkxVenue = 'okx_perp') => venue === 'okx_spot' ? `${coin}-USDT` : `${coin}-USDT-SWAP`;
export const fallback = (coin: Coin) => coin === 'BTC' ? .01 : coin === 'ETH' ? .1 : 0;
// OKX retires port 8443; the same public socket serves perp and spot on 443.
export const urls = () => 'wss://ws.okx.com/ws/v5/public';

export function subscribe(ws: WebSocket, coin: Coin, venue: OkxVenue = 'okx_perp', channels: Channels = 'all') {
  const instId = instrument(coin, venue);
  const args: Record<string, string>[] = [];
  if (channels !== 'books') args.push({ channel: 'trades', instId });
  if (channels !== 'trades') args.push({ channel: 'books', instId });
  if (channels === 'all' && venue === 'okx_perp') args.push({ channel: 'liquidation-orders', instType: 'SWAP' });
  ws.send(JSON.stringify({ op: 'subscribe', args }));
}

/** Spot sizes are already base coin, so the caller passes scale 1. */
export function parse(raw: string | Wire | null, { coin, scale, venue = 'okx_perp' }: { coin: Coin; scale: number; venue?: OkxVenue }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  if (!m || !Array.isArray(m.data)) return [];
  const instId = instrument(coin, venue);
  if (venue === 'okx_perp' && m.arg?.channel === 'liquidation-orders') {
    return m.data.filter(d => d.instId === instId && Array.isArray(d.details)).flatMap(d => d.details.flatMap(
      (o: Record<string, string>) => o.posSide === 'long' || o.posSide === 'short'
        ? liq(venue, coin, Number(o.ts), Number(o.bkPx), Number(o.sz) * scale, o.posSide) : []));
  }
  if (m.arg?.instId !== instId) return [];
  if (m.arg.channel === 'trades') {
    return m.data.flatMap(d => d.side === 'buy' || d.side === 'sell'
      ? trade(venue, coin, +d.ts, +d.px, +d.sz * scale, d.side, d.tradeId) : []);
  }
  if (m.arg.channel === 'books' && (m.action === 'snapshot' || m.action === 'update')) {
    return m.data.map((d): BookMsg => ({ kind: m.action === 'snapshot' ? 'snapshot' : 'delta', venue, coin,
      t: +d.ts, seq: +d.seqId, prevSeq: +d.prevSeqId, ...bookSides(d.bids, d.asks, scale) }));
  }
  return [];
}

export async function multiplier(coin: Coin): Promise<number> {
  const data = await jsonAt(`https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${instrument(coin)}`);
  const entry = data.data?.[0];
  const scale = Number(entry?.ctVal) * Number(entry?.ctMult || 1);
  if (positive(scale)) return scale;
  const known = fallback(coin);
  if (!known) throw new Error('Missing OKX contract size');
  return known;
}

export async function fullBook(coin: Coin, scale: number): Promise<BookMsg> {
  const response = await jsonAt(`https://www.okx.com/api/v5/market/books-full?instId=${instrument(coin)}&sz=5000`);
  const data = response.data?.[0];
  if (!data) throw new Error('OKX full book unavailable');
  return { kind: 'snapshot', venue: 'okx_perp', coin, t: +data.ts, source: 'rest',
    ...bookSides(data.bids, data.asks, scale) };
}
