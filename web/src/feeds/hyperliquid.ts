// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { nSigFigsFor } from '../config';
import { bookSides, decode, orders, trade, type Channels, type FeedEvent } from './types';

const venue = 'hyperliquid_perp';
export const urls = () => 'wss://api.hyperliquid.xyz/ws';
export { nSigFigsFor };

export function subscribe(ws: WebSocket, coin: Coin, channels: Channels = 'all') {
  if (channels !== 'books') ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
  if (channels !== 'trades') ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin } }));
  if (channels === 'all') ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'activeAssetCtx', coin } }));
}

export function subscribeRounded(ws: WebSocket, coin: Coin) {
  ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin, nSigFigs: nSigFigsFor(coin) } }));
}

export function parse(raw: string, { coin, precision = 'native' }: { coin: Coin; precision?: 'native' | 'rounded' }): FeedEvent[] {
  const m = decode(raw);
  if (precision === 'native' && m?.channel === 'trades' && Array.isArray(m.data)) {
    return m.data.flatMap(d => d.coin === coin && (d.side === 'B' || d.side === 'A')
      ? trade(venue, coin, +d.time, +d.px, +d.sz, d.side === 'B' ? 'buy' : 'sell', Number.isSafeInteger(d.tid) ? `${d.time}:${d.tid}` : undefined) : []);
  }
  const d = m?.data;
  if (m?.channel === 'l2Book' && d?.coin === coin && Array.isArray(d.levels)) {
    if (!Array.isArray(d.levels[0]) || !Array.isArray(d.levels[1])) return [];
    const side = (idx: number) => orders(d.levels[idx]?.map((o: Record<string, unknown>) => [o?.px, o?.sz]));
    const counts = (idx: number) => {
      const out = new Map<number, number>();
      if (precision !== 'native') return out;
      for (const o of d.levels[idx] ?? []) {
        const px = Number(o?.px), n = Number(o?.n);
        if (Number.isFinite(px) && px > 0 && Number.isFinite(n) && n >= 1) out.set(px, n);
      }
      return out;
    };
    return [{ kind: 'snapshot', venue, coin, t: +d.time, precision, ...bookSides(d.levels[0], d.levels[1], 1, side(0), side(1)),
      ...(precision === 'native' && { counts: { bids: counts(0), asks: counts(1) } }) }];
  }
  return [];
}
