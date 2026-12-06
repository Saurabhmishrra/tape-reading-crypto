// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { decode, liq, orders, trade, type FeedEvent } from './types';

const venue = 'bybit_perp';
export const urls = () => 'wss://stream.bybit.com/v5/public/linear';
export function subscribe(ws: WebSocket, coin: Coin) {
  ws.send(JSON.stringify({ op: 'subscribe', args: [`publicTrade.${coin}USDT`, `allLiquidation.${coin}USDT`, `orderbook.1000.${coin}USDT`] }));
}

export function parse(raw: string, { coin }: { coin: Coin }): FeedEvent[] {
  const m = decode(raw);
  const topic = m?.topic;
  if (typeof topic !== 'string' || !topic.endsWith(`.${coin}USDT`)) return [];
  if (topic.startsWith('orderbook.') && (m?.type === 'snapshot' || m?.type === 'delta') && m.data) {
    const d = m.data;
    return [{ kind: m.type === 'snapshot' || d.u === 1 ? 'snapshot' : 'delta', venue, coin,
      t: Number(m.cts ?? m.ts), seq: +d.u, bids: orders(d.b), asks: orders(d.a) }];
  }
  if (!Array.isArray(m?.data)) return [];
  if (topic.startsWith('publicTrade.')) {
    return m.data.flatMap(d => d.S === 'Buy' || d.S === 'Sell'
      ? trade(venue, coin, +d.T, +d.p, +d.v, d.S === 'Buy' ? 'buy' : 'sell', d.i) : []);
  }
  if (topic.startsWith('allLiquidation.')) {
    return m.data.flatMap(d => d.S === 'Buy' || d.S === 'Sell'
      ? liq(venue, coin, +d.T, +d.p, +d.v, d.S === 'Buy' ? 'long' : 'short') : []);
  }
  return [];
}
