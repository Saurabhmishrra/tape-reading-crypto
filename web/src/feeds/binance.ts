// Adapted from tape_reader/normalize.py and tape_reader/bookfeeds.py
import type { Coin } from '../types';
import { bookSides, decode, jsonAt, liq, trade, type BookMsg, type FeedEvent, type Wire } from './types';

export type BinanceVenue = 'binance_perp' | 'binance_spot';

export function urls(coin: Coin, venue: BinanceVenue) {
  const symbol = `${coin.toLowerCase()}usdt`;
  if (venue === 'binance_perp') {
    return {
      trades: `wss://fstream.binance.com/market/stream?streams=${symbol}@aggTrade/${symbol}@forceOrder`,
      book: `wss://fstream.binance.com/public/stream?streams=${symbol}@depth@100ms`,
    };
  }
  const root = 'wss://stream.binance.com:9443/ws';
  return { trades: `${root}/${symbol}@aggTrade`, book: `${root}/${symbol}@depth@100ms` };
}

export function parse(raw: string | Wire | null, ctx: { coin: Coin; venue: BinanceVenue }): FeedEvent[] {
  const root = typeof raw === 'string' ? decode(raw) : raw;
  const m = root?.data ?? root;
  if (!m) return [];
  const { coin, venue } = ctx;
  if ((m.s ?? m.o?.s) !== `${coin}USDT`) return [];
  if (m.e === 'aggTrade' && typeof m.m === 'boolean') {
    return trade(venue, coin, +m.T, +m.p, +m.q, m.m ? 'sell' : 'buy', m.a);
  }
  if (m.e === 'forceOrder' && (m.o.S === 'SELL' || m.o.S === 'BUY')) {
    const o = m.o;
    return liq(venue, coin, +o.T, +o.ap || +o.p, +o.z || +o.q, o.S === 'SELL' ? 'long' : 'short');
  }
  if (m.e === 'depthUpdate' && Number.isSafeInteger(m.u) && Number.isSafeInteger(m.U)) {
    return [{ kind: 'delta', coin, venue, t: +m.E, firstSeq: m.U, seq: m.u, prevSeq: m.pu,
      ...bookSides(m.b, m.a) }];
  }
  return [];
}

export async function fetchSnapshot(coin: Coin, venue: BinanceVenue): Promise<BookMsg> {
  const url = venue === 'binance_perp'
    ? `https://fapi.binance.com/fapi/v1/depth?symbol=${coin}USDT&limit=1000`
    : `https://data-api.binance.vision/api/v3/depth?symbol=${coin}USDT&limit=5000`;
  const data = await jsonAt(url);
  if (!Number.isSafeInteger(data.lastUpdateId)) throw new Error('missing Binance book sequence');
  return { kind: 'snapshot', coin, venue, t: Number(data.T ?? data.E) || Date.now(), source: 'rest',
    ...(!Number(data.T ?? data.E) && { timestamp: 'receipt' as const }), seq: data.lastUpdateId,
    ...bookSides(data.bids, data.asks) };
}
