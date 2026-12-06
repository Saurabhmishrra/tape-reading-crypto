// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { decode, orders, trade, type FeedEvent } from './types';

const venue = 'hyperliquid_perp';
export const urls = () => 'wss://api.hyperliquid.xyz/ws';
export function subscribe(ws: WebSocket, coin: Coin) {
  ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
  ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin } }));
  ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'activeAssetCtx', coin } }));
}

export function parse(raw: string, { coin }: { coin: Coin }): FeedEvent[] {
  const m = decode(raw);
  if (m?.channel === 'trades' && Array.isArray(m.data)) {
    return m.data.flatMap(d => d.coin === coin && (d.side === 'B' || d.side === 'A')
      ? trade(venue, coin, +d.time, +d.px, +d.sz, d.side === 'B' ? 'buy' : 'sell', Number.isSafeInteger(d.tid) ? `${d.time}:${d.tid}` : undefined) : []);
  }
  const d = m?.data;
  if (m?.channel === 'l2Book' && d?.coin === coin && Array.isArray(d.levels)) {
    const side = (idx: number) => orders(d.levels[idx]?.map((o: Record<string, unknown>) => [o.px, o.sz]));
    return [{ kind: 'snapshot', venue, coin, t: +d.time, bids: side(0), asks: side(1) }];
  }
  return [];
}
