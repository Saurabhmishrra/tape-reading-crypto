import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bitfinex from '../src/feeds/bitfinex';
import * as bitget from '../src/feeds/bitget';
import * as bybit from '../src/feeds/bybit';
import * as coinbase from '../src/feeds/coinbase';
import * as deribit from '../src/feeds/deribit';
import * as hyperliquid from '../src/feeds/hyperliquid';
import * as kraken from '../src/feeds/kraken';
import * as okx from '../src/feeds/okx';
import { VENUES } from '../src/config';

const posted: any[] = [];
vi.stubGlobal('self', Object.assign(globalThis, { postMessage: (m: unknown) => { posted.push(m); } }));
const { Market } = await import('../src/worker/engine.worker');

const sent = (fn: (ws: WebSocket) => void) => {
  const out: unknown[] = [];
  fn({ send: (s: string) => out.push(JSON.parse(s)) } as unknown as WebSocket);
  return out;
};

describe('adapters: channels', () => {
  it('Bybit', () => {
    expect(sent(ws => bybit.subscribe(ws, 'BTC', 'bybit_perp', 'trades'))).toEqual([{ op: 'subscribe', args: ['publicTrade.BTCUSDT'] }]);
    expect(sent(ws => bybit.subscribe(ws, 'BTC', 'bybit_spot', 'trades'))).toEqual([{ op: 'subscribe', args: ['publicTrade.BTCUSDT'] }]);
    expect(sent(ws => bybit.subscribe(ws, 'BTC', 'bybit_perp', 'books'))).toEqual([{ op: 'subscribe', args: ['orderbook.1000.BTCUSDT'] }]);
    expect(sent(ws => bybit.subscribe(ws, 'BTC', 'bybit_spot', 'books'))).toEqual([{ op: 'subscribe', args: ['orderbook.200.BTCUSDT'] }]);
  });
  it('OKX', () => {
    expect(sent(ws => okx.subscribe(ws, 'BTC', 'okx_perp', 'trades'))).toEqual([{ op: 'subscribe', args: [{ channel: 'trades', instId: 'BTC-USDT-SWAP' }] }]);
    expect(sent(ws => okx.subscribe(ws, 'BTC', 'okx_spot', 'books'))).toEqual([{ op: 'subscribe', args: [{ channel: 'books', instId: 'BTC-USDT' }] }]);
    expect(sent(ws => okx.subscribe(ws, 'BTC', 'okx_perp', 'books'))).toEqual([{ op: 'subscribe', args: [{ channel: 'books', instId: 'BTC-USDT-SWAP' }] }]);
  });
  it('Bitget', () => {
    expect(sent(ws => bitget.subscribe(ws, 'BTC', 'trades'))).toEqual([{ op: 'subscribe', args: [{ instType: 'USDT-FUTURES', channel: 'trade', instId: 'BTCUSDT' }] }]);
    expect(sent(ws => bitget.subscribe(ws, 'BTC', 'books'))).toEqual([{ op: 'subscribe', args: [{ instType: 'USDT-FUTURES', channel: 'books', instId: 'BTCUSDT' }] }]);
  });
  it('Deribit', () => {
    const heartbeat = { jsonrpc: '2.0', id: 1, method: 'public/set_heartbeat', params: { interval: 30 } };
    expect(sent(ws => deribit.subscribe(ws, 'BTC', 'trades'))).toEqual([heartbeat,
      { jsonrpc: '2.0', id: 2, method: 'public/subscribe', params: { channels: ['trades.BTC-PERPETUAL.100ms'] } }]);
    expect(sent(ws => deribit.subscribe(ws, 'BTC', 'books'))).toEqual([heartbeat,
      { jsonrpc: '2.0', id: 2, method: 'public/subscribe', params: { channels: ['book.BTC-PERPETUAL.100ms'] } }]);
  });
  it('Hyperliquid', () => {
    expect(sent(ws => hyperliquid.subscribe(ws, 'BTC', 'trades'))).toEqual([{ method: 'subscribe', subscription: { type: 'trades', coin: 'BTC' } }]);
    expect(sent(ws => hyperliquid.subscribe(ws, 'BTC', 'books'))).toEqual([{ method: 'subscribe', subscription: { type: 'l2Book', coin: 'BTC' } }]);
  });
  it('Kraken', () => {
    expect(sent(ws => kraken.subscribe(ws, 'BTC', 'trades'))).toEqual([{ method: 'subscribe', params: { channel: 'trade', symbol: ['BTC/USD'], snapshot: false } }]);
    expect(sent(ws => kraken.subscribe(ws, 'BTC', 'books'))).toEqual([{ method: 'subscribe', params: { channel: 'book', symbol: ['BTC/USD'], depth: 1000 } }]);
  });
  it('Bitfinex', () => {
    expect(sent(ws => bitfinex.subscribe(ws, 'BTC', 'trades'))).toEqual([{ event: 'subscribe', channel: 'trades', symbol: 'tBTCUSD' }]);
    expect(sent(ws => bitfinex.subscribe(ws, 'BTC', 'books'))).toEqual([{ event: 'subscribe', channel: 'book', symbol: 'tBTCUSD', prec: 'P0', freq: 'F0', len: '250' }]);
  });
  it('Coinbase', () => {
    expect(sent(ws => coinbase.subscribe(ws, 'BTC', true, 'trades'))).toEqual([{ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'heartbeat'] }]);
    expect(sent(ws => coinbase.subscribe(ws, 'BTC', true, 'books'))).toEqual([
      { type: 'subscribe', product_ids: ['BTC-USD'], channels: ['heartbeat'] },
      { type: 'subscribe', product_ids: ['BTC-USD'], channels: ['level2_batch'] }]);
  });
});

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  deliver(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; this.onclose?.(); }
}

describe('Market in trades mode', () => {
  let market: InstanceType<typeof Market>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 9, 12, 0, 0, 100));
    FakeSocket.all = [];
    posted.length = 0;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    market = new Market('BTC', Date.now, undefined, undefined, 'trades');
    market.start();
  });
  afterEach(() => { market.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.stubGlobal('self', globalThis); });

  it('opens no book socket, subscribes to no book, and posts lanes only', () => {
    for (const s of FakeSocket.all) s.open();
    expect(FakeSocket.all.some(s => s.url.includes('@depth'))).toBe(false);
    const frames = FakeSocket.all.flatMap(s => s.sent).join(' ');
    for (const word of ['orderbook', 'books', 'book', 'l2Book', 'level2_batch', 'activeAssetCtx', 'allLiquidation', 'liquidation-orders'])
      expect(frames).not.toContain(word);
    const perp = FakeSocket.all.find(s => s.url.includes('fstream.binance.com/market'))!;
    const lane = VENUES.findIndex(v => v.id === 'binance_perp');
    perp.deliver({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', s: 'BTCUSDT', a: 1, p: '50000', q: '0.5', T: Date.now(), m: false } });
    perp.deliver({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', s: 'BTCUSDT', a: 2, p: '50000', q: '0.2', T: Date.now(), m: true } });
    vi.advanceTimersByTime(2500);
    const lanes = posted.filter(m => m.kind === 'lanes');
    expect(lanes.length).toBeGreaterThan(0);
    const V = VENUES.length;
    let buy = 0, sell = 0;
    for (const m of lanes) for (let i = 0; i < m.n; i++) { buy += m.buy[i * V + lane]; sell += m.sell[i * V + lane]; }
    expect(buy).toBeCloseTo(25000, -1);
    expect(sell).toBeCloseTo(10000, -1);
    expect(posted.filter(m => m.kind !== 'lanes')).toEqual([]);
  });

  it('watchdog reconnects a silent venue after 90 s and leaves a talking one alone', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const s of FakeSocket.all) s.open();
    const perp = FakeSocket.all.find(s => s.url.includes('fstream.binance.com/market'))!;
    const spot = FakeSocket.all.find(s => s.url.includes('stream.binance.com') && !s.url.includes('fstream'))!;
    const before = FakeSocket.all.length;
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(30_000);
      perp.deliver({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', s: 'BTCUSDT', a: 10 + i, p: '50000', q: '0.1', T: Date.now(), m: false } });
    }
    // spot (and every other venue) was silent for 120 s; perp spoke every 30 s
    expect(spot.readyState).toBe(3);
    expect(perp.readyState).toBe(1);
    vi.advanceTimersByTime(2000); // reconnect backoff opens a fresh socket
    expect(FakeSocket.all.length).toBeGreaterThan(before);
    log.mockRestore();
  });

  it('logs every venue last-message age every 5 minutes', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const s of FakeSocket.all) s.open();
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    expect(log.mock.calls.some(c => String(c[0]).includes('last message age') && String(c[0]).includes('binance_perp='))).toBe(true);
    log.mockRestore();
  });

  it('full and depth modes never run the watchdog', () => {
    market.close();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    FakeSocket.all = [];
    const full = new Market('BTC', Date.now, undefined, undefined, 'full');
    full.start();
    for (const s of FakeSocket.all) s.open();
    vi.advanceTimersByTime(400_000);
    expect(log.mock.calls.some(c => String(c[0]).includes('last message age') || String(c[0]).includes('no message for'))).toBe(false);
    full.close();
    log.mockRestore();
  });
});
