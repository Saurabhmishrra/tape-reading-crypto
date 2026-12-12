import type { Coin } from '../types';
import { bookNumber, decode, positive, trade, type BookMsg, type Channels, type FeedEvent, type Order } from './types';

const venue = 'bitfinex_spot';
const symbol = (coin: Coin) => `t${coin}${coin.length > 3 ? ':' : ''}USD`;
export const urls = () => 'wss://api-pub.bitfinex.com/ws/2';

/** Per-connection state: the server assigns chanIds on each connection, so a reconnect needs a fresh one. */
export interface Session { chans: Map<number, 'book' | 'trades'> }
export const session = (): Session => ({ chans: new Map() });

export function subscribe(ws: WebSocket, coin: Coin, channels: Channels = 'all') {
  if (channels !== 'trades') ws.send(JSON.stringify({ event: 'subscribe', channel: 'book', symbol: symbol(coin), prec: 'P0', freq: 'F0', len: '250' }));
  if (channels !== 'books') ws.send(JSON.stringify({ event: 'subscribe', channel: 'trades', symbol: symbol(coin) }));
}

/** Info 20051 asks clients to reconnect; 20060 announces maintenance. */
export function wantsReconnect(raw: string) {
  const m = decode(raw);
  return m?.event === 'info' && (m.code === 20051 || m.code === 20060);
}

/** Row [price, count, amount]: count 0 deletes. amount > 0 is a bid, < 0 an ask. Sizes are base coin. */
function book(rows: number[][]): BookMsg {
  const bids: Order[] = [], asks: Order[] = [];
  for (const [price, count, amount] of rows) {
    if (!positive(price!) || !Number.isSafeInteger(count) || count! < 0 || !Number.isFinite(amount) || !amount) continue;
    (amount! > 0 ? bids : asks).push([price!, count === 0 ? 0 : Math.abs(amount!)]);
  }
  return { kind: 'snapshot', venue, coin: 'BTC', t: 0, bids, asks, timestamp: 'receipt',
    ...(bids.length + asks.length !== rows.length && { invalidDepth: true as const }) };
}

/**
 * Websocket only: the REST host sends no CORS header. The book has no timestamp or sequence, so it is stamped
 * on receipt and gated by freshness; a heartbeat on the book channel is an empty delta that keeps it live.
 * Trades come from `te` only; `tu` repeats it and the trade snapshot is history.
 */
export function parse(raw: string, { coin, session: s, now = Date.now }: { coin: Coin; session: Session; now?: () => number }): FeedEvent[] {
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(m)) {
    const e = decode(raw);
    if (e?.event === 'subscribed' && e.symbol === symbol(coin) && Number.isSafeInteger(e.chanId)
      && (e.channel === 'book' || e.channel === 'trades')) s.chans.set(e.chanId, e.channel);
    else if (e?.event === 'unsubscribed') s.chans.delete(e.chanId);
    return [];
  }
  const channel = s.chans.get(m[0]), body: unknown = m[1];
  if (!channel) return [];
  if (channel === 'trades') {
    const row = m[2];
    if (body !== 'te' || !Array.isArray(row)) return [];
    const [id, t, amount, price] = row.map(Number) as [number, number, number, number];
    return Number.isFinite(amount) && amount !== 0 ? trade(venue, coin, t, price, Math.abs(amount), amount > 0 ? 'buy' : 'sell', id) : [];
  }
  const t = now();
  if (body === 'hb') return [{ kind: 'delta', venue, coin, t, bids: [], asks: [], timestamp: 'receipt' }];
  if (!Array.isArray(body)) return [];
  const snapshot = body.length === 0 || Array.isArray(body[0]);
  const rows = (snapshot ? body : [body]).map((r: unknown) => Array.isArray(r) ? r.map(bookNumber) : []);
  return [{ ...book(rows), kind: snapshot ? 'snapshot' : 'delta', coin, t }];
}
