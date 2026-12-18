// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { bookSides, decode, jsonAt, orders, trade, type BookMsg, type Channels, type FeedEvent, type Wire } from './types';

const venue = 'coinbase_spot';
export const urls = () => 'wss://ws-feed.exchange.coinbase.com';

export function subscribe(ws: WebSocket, coin: Coin, book = true, channels: Channels = 'all') {
  const product_ids = [`${coin}-USD`];
  ws.send(JSON.stringify({ type: 'subscribe', product_ids, channels: channels === 'books' ? ['heartbeat'] : ['matches', 'heartbeat'] }));
  if (book && channels !== 'trades') ws.send(JSON.stringify({ type: 'subscribe', product_ids, channels: ['level2_batch'] }));
}

export function parse(raw: string | Wire | null, { coin }: { coin: Coin }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  if (!m || m.product_id !== `${coin}-USD`) return [];
  if (m.type === 'match' && (m.side === 'sell' || m.side === 'buy')) {
    return trade(venue, coin, Date.parse(m.time), +m.price, +m.size, m.side === 'sell' ? 'buy' : 'sell', m.trade_id);
  }
  if (m.type === 'snapshot') {
    return [{ kind: 'snapshot', venue, coin, t: Date.now(), timestamp: 'receipt', ...bookSides(m.bids, m.asks) }];
  }
  if (m.type === 'l2update' && Array.isArray(m.changes)) {
    const side = (name: string) => orders(m.changes.filter((o: string[]) => Array.isArray(o) && o[0] === name).map((o: string[]) => o.slice(1)));
    const bids = side('buy'), asks = side('sell');
    return [{ kind: 'delta', venue, coin, t: Date.parse(m.time), bids, asks,
      ...(bids.length + asks.length !== m.changes.length && { invalidDepth: true as const }) }];
  }
  return [];
}

export async function fetchSnapshot(coin: Coin): Promise<BookMsg> {
  const m = await jsonAt(`https://api.exchange.coinbase.com/products/${coin}-USD/book?level=2`);
  if (!Array.isArray(m.bids) || !Array.isArray(m.asks)) throw new Error('Coinbase book unavailable');
  return { kind: 'snapshot', venue, coin, t: Date.now(), source: 'rest', timestamp: 'receipt', ...bookSides(m.bids, m.asks) };
}
