// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { bookSides, decode, liq, trade, type Channels, type FeedEvent, type Wire } from './types';

export type BybitVenue = 'bybit_perp' | 'bybit_spot';
export const urls = (venue: BybitVenue = 'bybit_perp') =>
  `wss://stream.bybit.com/v5/public/${venue === 'bybit_spot' ? 'spot' : 'linear'}`;
export function subscribe(ws: WebSocket, coin: Coin, venue: BybitVenue = 'bybit_perp', channels: Channels = 'all') {
  const args = channels === 'books' ? [`orderbook.${venue === 'bybit_spot' ? 200 : 1000}.${coin}USDT`]
    : channels === 'trades' ? [`publicTrade.${coin}USDT`] : venue === 'bybit_spot'
    ? [`publicTrade.${coin}USDT`, `orderbook.200.${coin}USDT`]
    : [`publicTrade.${coin}USDT`, `allLiquidation.${coin}USDT`, `orderbook.1000.${coin}USDT`];
  ws.send(JSON.stringify({ op: 'subscribe', args }));
}

export function parse(raw: string | Wire | null, { coin, venue = 'bybit_perp' }: { coin: Coin; venue?: BybitVenue }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  const topic = m?.topic;
  if (typeof topic !== 'string' || !topic.endsWith(`.${coin}USDT`)) return [];
  if (topic.startsWith('orderbook.') && (m?.type === 'snapshot' || m?.type === 'delta') && m.data) {
    const d = m.data;
    return [{ kind: m.type === 'snapshot' || d.u === 1 ? 'snapshot' : 'delta', venue, coin,
      t: Number(m.cts ?? m.ts), seq: +d.u, ...bookSides(d.b, d.a) }];
  }
  if (!Array.isArray(m?.data)) return [];
  if (topic.startsWith('publicTrade.')) {
    return m.data.flatMap(d => d.S === 'Buy' || d.S === 'Sell'
      ? trade(venue, coin, +d.T, +d.p, +d.v, d.S === 'Buy' ? 'buy' : 'sell', d.i) : []);
  }
  if (venue === 'bybit_perp' && topic.startsWith('allLiquidation.')) {
    return m.data.flatMap(d => d.S === 'Buy' || d.S === 'Sell'
      ? liq(venue, coin, +d.T, +d.p, +d.v, d.S === 'Buy' ? 'long' : 'short') : []);
  }
  return [];
}
