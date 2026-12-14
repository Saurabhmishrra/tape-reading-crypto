import type { Coin } from '../types';
import { bookSides, decode, trade, type BookMsg, type Channels, type FeedEvent, type Wire } from './types';

const venue = 'bitget_perp';
const instType = 'USDT-FUTURES';
export const urls = () => 'wss://ws.bitget.com/v2/ws/public';

export function subscribe(ws: WebSocket, coin: Coin, channels: Channels = 'all') {
  const instId = `${coin}USDT`;
  const args: { instType: string; channel: string; instId: string }[] = [];
  if (channels !== 'trades') args.push({ instType, channel: 'books', instId });
  if (channels !== 'books') args.push({ instType, channel: 'trade', instId });
  ws.send(JSON.stringify({ op: 'subscribe', args }));
}

/** Sizes are base coin. `side` on a trade is the taker's. The `pong` reply is not JSON and is dropped. */
export function parse(raw: string | Wire | null, { coin }: { coin: Coin }): FeedEvent[] {
  const m = typeof raw === 'string' ? decode(raw) : raw;
  if (!m || !Array.isArray(m.data) || m.arg?.instId !== `${coin}USDT`) return [];
  if (m.arg.channel === 'trade') {
    return m.data.flatMap(d => d.side === 'buy' || d.side === 'sell'
      ? trade(venue, coin, +d.ts, +d.price, +d.size, d.side, d.tradeId) : []);
  }
  if (m.arg.channel === 'books' && (m.action === 'snapshot' || m.action === 'update')) {
    return m.data.map((d): BookMsg => ({ kind: m.action === 'snapshot' ? 'snapshot' : 'delta', venue, coin,
      t: +d.ts, seq: +d.seq, ...bookSides(d.bids, d.asks) }));
  }
  return [];
}
