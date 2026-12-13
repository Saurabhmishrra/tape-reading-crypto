// Adapted from tape_reader/normalize.py
import type { Coin } from '../types';
import { nSigFigsFor } from '../config';
import { bookSides, decode, orders, trade, type Channels, type FeedEvent, type Wire } from './types';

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

export function parse(raw: string | Wire | null, { coin, precision = 'native' }: { coin: Coin; precision?: 'native' | 'rounded' }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  if (precision === 'native' && m?.channel === 'trades' && Array.isArray(m.data)) return orderPrints(m.data, coin);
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

type Fill = { coin?: unknown; side?: unknown; px?: unknown; sz?: unknown; time?: unknown; tid?: unknown; hash?: unknown; users?: unknown };
const BLANK_HASH = /^0x0*$/;

/**
 * Hyperliquid sends one trade per resting order filled, so a single market order shows up as many small fills.
 * Fills of one taker order (same transaction hash and side) are merged into one print at their average price, the
 * way Binance's aggregated trades already arrive. Orders the exchange places itself (TWAP slices, liquidations)
 * carry a blank hash: those merge by taker wallet and time instead.
 */
export function orderPrints(fills: readonly Fill[], coin: Coin): FeedEvent[] {
  const orders = new Map<string, { t: number; side: 'buy' | 'sell'; notional: number; size: number; id?: string }>();
  for (const d of fills) {
    if (d?.coin !== coin || (d.side !== 'B' && d.side !== 'A')) continue;
    const t = Number(d.time), px = Number(d.px), size = Number(d.sz);
    if (!(t > 0 && px > 0 && size > 0)) continue;
    const side = d.side === 'B' ? 'buy' : 'sell';
    const tid = Number.isSafeInteger(d.tid) ? d.tid as number : null;
    const taker = Array.isArray(d.users) && typeof d.users[side === 'buy' ? 0 : 1] === 'string' ? d.users[side === 'buy' ? 0 : 1] : null;
    const hash = typeof d.hash === 'string' && !BLANK_HASH.test(d.hash) ? d.hash : null;
    const key = hash ? `${side}|${hash}` : taker ? `${side}|${taker}|${t}` : `${side}|${t}|${tid ?? orders.size}`;
    const order = orders.get(key);
    if (order) { order.notional += px * size; order.size += size; continue; }
    orders.set(key, { t, side, notional: px * size, size, ...(tid === null ? {} : { id: `${t}:${tid}` }) });
  }
  return [...orders.values()].flatMap(o => trade(venue, coin, o.t, o.notional / o.size, o.size, o.side, o.id));
}
