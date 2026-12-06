import type { Coin } from '../types';
import { decode, orders, trade, type BookMsg, type FeedEvent } from './types';

const venue = 'kraken_spot';
const symbol = (coin: Coin) => `${coin}/USD`;
export const BOOK_DEPTH = 1000;
export const urls = () => 'wss://ws.kraken.com/v2';
export const ping = () => '{"method":"ping"}';

export function subscribe(ws: WebSocket, coin: Coin) {
  ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'book', symbol: [symbol(coin)], depth: BOOK_DEPTH } }));
  ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'trade', symbol: [symbol(coin)], snapshot: false } }));
}

const levels = (rows: unknown) => orders(Array.isArray(rows) ? rows.map(r => [r?.price, r?.qty]) : []);

/**
 * No sequence number: freshness gates the book. Kraken sends only the best `depth` levels, so a level that
 * slides past the edge is never deleted; VenueBook trims to the depth (MAX_DEPTH). Trade `side` is the taker's.
 * The book checksum covers the top ten levels only, so it cannot show a stale far level and is not used.
 */
export function parse(raw: string, { coin }: { coin: Coin }): FeedEvent[] {
  const m = decode(raw);
  if (!m || !Array.isArray(m.data)) return [];
  if (m.channel === 'trade' && m.type === 'update') {
    return m.data.flatMap(d => d.symbol === symbol(coin) && (d.side === 'buy' || d.side === 'sell')
      ? trade(venue, coin, Date.parse(d.timestamp), +d.price, +d.qty, d.side, d.trade_id) : []);
  }
  if (m.channel === 'book' && (m.type === 'snapshot' || m.type === 'update')) {
    return m.data.filter(d => d.symbol === symbol(coin)).map((d): BookMsg => ({ kind: m.type === 'snapshot' ? 'snapshot' : 'delta',
      venue, coin, t: Date.parse(d.timestamp), bids: levels(d.bids), asks: levels(d.asks) }));
  }
  return [];
}
