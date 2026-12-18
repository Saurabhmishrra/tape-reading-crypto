import type { Coin } from '../types';
import { bookSides, bookNumber, decode, liq, trade, positive, type BookMsg, type Channels, type FeedEvent, type Order, type Wire } from './types';

const venue = 'deribit_perp';
const instrument = (coin: Coin) => `${coin}-PERPETUAL`;
export const urls = () => 'wss://www.deribit.com/ws/api/v2';

export function subscribe(ws: WebSocket, coin: Coin, channels: Channels = 'all') {
  // The server asks for a public/test every 30 s; reply() answers it.
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'public/set_heartbeat', params: { interval: 30 } }));
  const names: string[] = [];
  if (channels !== 'books') names.push(`trades.${instrument(coin)}.100ms`);
  if (channels !== 'trades') names.push(`book.${instrument(coin)}.100ms`);
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'public/subscribe', params: { channels: names } }));
}

/** The reply a message needs, if any: a heartbeat test_request is answered with public/test. */
export function reply(raw: string): string | null {
  if (!raw.includes('test_request')) return null;
  const m = decode(raw);
  return m?.method === 'heartbeat' && m.params?.type === 'test_request'
    ? JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'public/test', params: {} }) : null;
}

/** Inverse books send USD amounts. Linear books send base amounts. */
function levels(rows: unknown, linear: boolean): Order[] {
  if (!Array.isArray(rows)) return [];
  const out: Order[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const price = bookNumber(row[1]), amount = row[0] === 'delete' ? 0 : bookNumber(row[2]);
    if (positive(price) && Number.isFinite(amount) && amount >= 0) out.push([price, linear ? amount : amount / price]);
  }
  return out;
}

/**
 * Amounts are USD contracts. Trade `direction` is the taker's. A `liquidation` flag marks M (the maker was
 * liquidated), T (the taker was) or MT (both). Liq.side is the liquidated position, as the other venues emit it:
 * a liquidated long is a forced sell. The taker's direction is its order side, the maker's is the opposite.
 */
export function parse(raw: string | Wire | null, { coin, linear = false }: { coin: Coin; linear?: boolean }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  const channel: unknown = m?.method === 'subscription' ? m.params?.channel : null, data: Wire | undefined = m?.params?.data;
  if (typeof channel !== 'string' || !data) return [];
  if (channel === `book.${instrument(coin)}.100ms` && !Array.isArray(data) && (data.type === 'snapshot' || data.type === 'change')) {
    return [{ kind: data.type === 'snapshot' ? 'snapshot' : 'delta', venue, coin, t: +data.timestamp,
      seq: +data.change_id, prevSeq: +data.prev_change_id, ...bookSides(data.bids, data.asks, 1, levels(data.bids, linear), levels(data.asks, linear)) } as BookMsg];
  }
  if (channel !== `trades.${instrument(coin)}.100ms` || !Array.isArray(data)) return [];
  return data.flatMap(d => {
    if (d.direction !== 'buy' && d.direction !== 'sell') return [];
    const t = +d.timestamp, px = +d.price, amount = +d.amount, size = linear ? amount : amount / px;
    const out = trade(venue, coin, t, px, size, d.direction, d.trade_id);
    if (!out.length) return out;
    const flag = typeof d.liquidation === 'string' ? d.liquidation : '';
    if (flag.includes('M')) out.push(...liq(venue, coin, t, px, size, d.direction === 'buy' ? 'long' : 'short'));
    if (flag.includes('T')) out.push(...liq(venue, coin, t, px, size, d.direction === 'sell' ? 'long' : 'short'));
    return out;
  });
}
