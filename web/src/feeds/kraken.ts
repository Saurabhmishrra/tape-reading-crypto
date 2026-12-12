import type { Coin } from '../types';
import { bookSides, bookNumber, decode, positive, trade, type BookMsg, type Channels, type FeedEvent, type Order } from './types';

const venue = 'kraken_spot';
const symbol = (coin: Coin) => `${coin}/USD`;
export const BOOK_DEPTH = 1000;
export const urls = () => 'wss://ws.kraken.com/v2';
export const ping = () => '{"method":"ping"}';

export function subscribe(ws: WebSocket, coin: Coin, channels: Channels = 'all') {
  if (channels !== 'trades') ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'book', symbol: [symbol(coin)], depth: BOOK_DEPTH } }));
  if (channels !== 'books') ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'trade', symbol: [symbol(coin)], snapshot: false } }));
}

// Quote the decimal tokens before JSON.parse can erase trailing zeroes. Consume entire strings
// so escaped quotes or key names inside a string value are left untouched.
const decimalTokens = /"(?:[^"\\]|\\.)*"(?:\s*:\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)?/g;
const bookDecimal = /^("(?:price|qty)"\s*:\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function digits(text: string) {
  const [coefficient, exp] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = coefficient!.split('.');
  const raw = whole + fraction;
  const point = whole!.length + Number(exp ?? 0);
  return (point > raw.length ? raw.padEnd(point, '0') : raw).replace(/^0+/, '');
}

function levels(value: unknown) {
  const orders: Order[] = [], checksum: string[] = [];
  if (!Array.isArray(value)) return { orders, checksum };
  for (const row of value) {
    const px = row?.price, qty = row?.qty;
    const price = bookNumber(px), size = bookNumber(qty);
    if (typeof px !== 'string' || typeof qty !== 'string'
      || !positive(price) || !Number.isFinite(size) || size < 0) continue;
    orders.push([price, size]);
    checksum.push(digits(px) + digits(qty));
  }
  return { orders, checksum };
}

/** WebSocket v2 order books are verified using the top ten asks followed by the top ten bids. */
export function parse(raw: string, { coin }: { coin: Coin }): FeedEvent[] {
  const m = decode(raw.includes('"book"') ? raw.replace(decimalTokens, token =>
    token.replace(bookDecimal, '$1"$2"')) : raw);
  if (!m || !Array.isArray(m.data)) return [];
  if (m.channel === 'trade' && m.type === 'update') {
    return m.data.flatMap(d => d.symbol === symbol(coin) && (d.side === 'buy' || d.side === 'sell')
      ? trade(venue, coin, Date.parse(d.timestamp), +d.price, +d.qty, d.side, d.trade_id) : []);
  }
  if (m.channel === 'book' && (m.type === 'snapshot' || m.type === 'update')) {
    return m.data.filter(d => d.symbol === symbol(coin)).map((d): BookMsg => {
      const bids = levels(d.bids), asks = levels(d.asks);
      return { kind: m.type === 'snapshot' ? 'snapshot' : 'delta', venue, coin, t: Date.parse(d.timestamp),
        ...bookSides(d.bids === undefined ? [] : d.bids, d.asks === undefined ? [] : d.asks, 1, bids.orders, asks.orders),
        checksum: { expected: Number.isSafeInteger(d.checksum) ? d.checksum : -1, bids: bids.checksum, asks: asks.checksum } };
    });
  }
  return [];
}
