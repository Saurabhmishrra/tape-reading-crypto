import 'fake-indexeddb/auto';
import { crc32 } from '../src/book/checksum';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The worker module reads `self` on import; Market is exported so it can be driven with fake sockets.
vi.stubGlobal('self', Object.assign(globalThis, { postMessage: () => {} }));
const { Market } = await import('../src/worker/engine.worker');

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
  deliver(m: unknown) { this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) }); }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; this.onclose?.(); }
}
const opened = (url: string) => FakeSocket.all.filter(s => s.url === url);

describe('R23: the worker routes gap reconnects through the throttle', () => {
  let market: InstanceType<typeof Market>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 7, 12));
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    market = new Market('BTC');
    market.start();
  });
  afterEach(() => { market.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.stubGlobal('self', globalThis); });

  it('a venue that gaps on every connection is resubscribed 1, 2, 4 ... s apart and at most 6 times a minute', () => {
    const url = 'wss://stream.bybit.com/v5/public/spot';
    const book = (u: number, type: 'snapshot' | 'delta') => ({ topic: 'orderbook.200.BTCUSDT', type, ts: Date.now(), cts: Date.now(),
      data: { s: 'BTCUSDT', b: [['99', '1']], a: [['101', '1']], u, seq: u } });
    const seen = new Set<FakeSocket>(), connectedAt: number[] = [];
    const start = Date.now();
    for (let step = 0; step < 1200; step++) {
      for (const socket of opened(url)) {
        if (socket.readyState === 0) { socket.open(); connectedAt.push(Date.now() - start); }
        if (socket.readyState === 1 && !seen.has(socket)) {
          seen.add(socket);
          socket.deliver(book(100, 'snapshot'));
          socket.deliver(book(105, 'delta')); // skips u: a gap
        }
      }
      vi.advanceTimersByTime(50);
    }
    // Resubscribes fire at 0, 1, 3, 7 ... s and the socket takes its own 1 s to come back, so connections land at 0, 1, 2, 4, 8 ...
    expect(connectedAt.slice(0, 5).map((t, i, a) => i ? Math.round((t - a[i - 1]!) / 1000) : 0)).toEqual([0, 1, 1, 2, 4]);
    for (const t of connectedAt) expect(connectedAt.filter(u => u >= t && u < t + 60_000).length).toBeLessThanOrEqual(7);
  });

  it('Deribit answers a test_request with public/test on the same socket', () => {
    const [socket] = opened('wss://www.deribit.com/ws/api/v2');
    socket!.open();
    expect(socket!.sent.map(s => JSON.parse(s).method)).toEqual(['public/set_heartbeat', 'public/subscribe']);
    socket!.deliver({ jsonrpc: '2.0', method: 'heartbeat', params: { type: 'test_request' } });
    expect(JSON.parse(socket!.sent.at(-1)!).method).toBe('public/test');
  });

  it('Kraken pings every 30 s and Bitfinex sends no REST or ping', () => {
    const [kraken] = opened('wss://ws.kraken.com/v2');
    kraken!.open();
    // keep the book fresh so the stale-book watchdog (20 s) does not reconnect before the ping is due
    const level = (price: number) => ({ price, qty: 1 });
    const book = (type: string) => ({ channel: 'book', type, data: [{ symbol: 'BTC/USD', bids: [level(99)], asks: [level(101)],
      checksum: crc32('1011991'), timestamp: new Date().toISOString() }] });
    kraken!.deliver(book('snapshot'));
    for (let i = 0; i < 30; i++) { vi.advanceTimersByTime(1000); kraken!.deliver(book('update')); }
    expect(kraken!.sent.filter(s => s === '{"method":"ping"}')).toHaveLength(1);
    const [bitfinex] = opened('wss://api-pub.bitfinex.com/ws/2');
    bitfinex!.open();
    expect(bitfinex!.sent.map(s => JSON.parse(s).event)).toEqual(['subscribe', 'subscribe']);
  });

  it('Bitfinex forgets its chanIds after a reconnect', () => {
    const url = 'wss://api-pub.bitfinex.com/ws/2';
    const [first] = opened(url);
    first!.open();
    first!.deliver({ event: 'subscribed', channel: 'trades', chanId: 5, symbol: 'tBTCUSD' });
    first!.close();
    vi.advanceTimersByTime(1500);
    const second = opened(url)[1]!;
    expect(second).toBeDefined();
    second.open();
    // chanId 5 now means nothing until the new connection's subscribed event says otherwise
    expect(() => second.deliver([5, 'te', [1, Date.now(), 1, 100]])).not.toThrow();
  });
});
