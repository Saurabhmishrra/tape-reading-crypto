import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { parse as binance } from '../src/feeds/binance';
import { parse as bybit } from '../src/feeds/bybit';
import { parse as okx } from '../src/feeds/okx';
import { parse as bitget } from '../src/feeds/bitget';
import { parse as coinbase } from '../src/feeds/coinbase';
import * as bitfinex from '../src/feeds/bitfinex';
import { parse as deribit } from '../src/feeds/deribit';
import { parse as kraken } from '../src/feeds/kraken';
import { ReconnectingSocket } from '../src/feeds/socket';
import type { BookMsg } from '../src/feeds/types';
import { VenueBook } from '../src/book/venueBook';
import { aggregate } from '../src/book/grid';
import { CandleBuilder } from '../src/engine/candles';
import { ColumnScheduler } from '../src/engine/columns';
import { fromVolume } from '../src/quality/metrics';
import { hourOfWeekProfile, sessionLabel, utcHourOfWeek } from '../src/session/clock';
import { gradeUpdatedAt, loadRemote, loadEpisodes } from '../src/data/remote';
import { ladderRows } from '../src/app/ladderModel';
import type { Candle } from '../src/types';

const coin = 'BTC' as const;
const venue = 'binance_perp' as const;
const msg = (m: Partial<BookMsg>): BookMsg => ({ kind: 'snapshot', coin, venue, t: 10, seq: 100,
  bids: [[99.95, 2], [99.70, 5]], asks: [[100.05, 2], [100.3, 5]], ...m });

describe('live feed decoding', () => {
  it('normalizes taker side, liquidated position side, and OKX contract units', () => {
    expect(binance(JSON.stringify({ e: 'aggTrade', s: 'BTCUSDT', T: 500, p: '100', q: '2', m: true }),
      { coin, venue })[0]).toMatchObject({ side: 'sell', usd: 200 });
    expect(binance(JSON.stringify({ e: 'forceOrder', o: { s: 'BTCUSDT', T: 100, ap: '123', z: '2', S: 'SELL' } }),
      { coin, venue })[0]).toMatchObject({ side: 'long', px: 123 });
    expect(bybit(JSON.stringify({ topic: 'allLiquidation.BTCUSDT', data: [{ S: 'Buy', T: 100, p: '123', v: '2' }] }),
      { coin })[0]).toMatchObject({ side: 'long', px: 123 });
    expect(okx(JSON.stringify({ arg: { channel: 'trades', instId: 'BTC-USDT-SWAP' },
      data: [{ px: '100', ts: '550', side: 'sell', sz: '50' }] }), { coin, scale: .01 })[0])
      .toMatchObject({ usd: 50, side: 'sell' });
    expect(coinbase(JSON.stringify({ type: 'match', product_id: 'BTC-USD', price: '101', size: '2',
      side: 'sell', time: '2026-12-06T00:00:00Z' }), { coin })[0]).toMatchObject({ side: 'buy' });
  });

  it('reconnects with capped exponential backoff and stops on close', () => {
    vi.useFakeTimers();
    try {
      const sockets: { close(): void; onclose?(): void }[] = [];
      const feed = new ReconnectingSocket('fixture', { onMessage() {}, backoffMs: [10, 20] }, () => {
        const socket: typeof sockets[number] = { close() { this.onclose?.(); } };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      });
      sockets[0]!.close();
      vi.advanceTimersByTime(9);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      sockets[1]!.close();
      vi.advanceTimersByTime(19);
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(3);
      feed.close();
      vi.advanceTimersByTime(100);
      expect(sockets).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it('recovers once when a failed handshake emits error and close', () => {
    vi.useFakeTimers();
    try {
      const sockets: { readyState: number; close(): void; onerror?(): void; onclose?(): void }[] = [];
      const feed = new ReconnectingSocket('fixture', { onMessage() {}, backoffMs: [10, 20] }, () => {
        const socket: typeof sockets[number] = { readyState: 0, close() { this.onerror?.(); this.onclose?.(); } };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      });
      const first = sockets[0]!;
      first.onerror?.();
      first.onclose?.();
      vi.advanceTimersByTime(20);
      expect(sockets).toHaveLength(2);
      feed.close();
      vi.advanceTimersByTime(20);
      expect(sockets).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});

describe('book, grid and chart', () => {
  it('links Binance only after a bridging event, then clears depth on any sequence gap', () => {
    const book = new VenueBook(venue);
    expect(book.apply(msg({}))).toBe('ok');
    expect(book.ready).toBe(false);
    expect(book.apply(msg({ kind: 'delta', firstSeq: 90, seq: 99 }))).toBe('ignored');
    expect(book.apply(msg({ kind: 'delta', firstSeq: 99, seq: 102, bids: [[99.95, 0]] }))).toBe('ok');
    expect(book.bestBid()).toBe(99.70);
    expect(book.apply(msg({ kind: 'delta', firstSeq: 110, seq: 111, prevSeq: 109 }))).toBe('gap');
    expect(book.bestAsk()).toBeNull();
    expect(book.needsSnapshot).toBe(true);
    expect(aggregate([book], coin, 100, 1000).bids.every(v => v === 0)).toBe(true);
  });

  it('sums notional across venues and reports partial depth', () => {
    const venues = ['coinbase_spot', 'hyperliquid_perp'] as const;
    const books = venues.map(venue => {
      const book = new VenueBook(venue);
      book.apply(msg({ venue }));
      return book;
    });
    expect(aggregate(books, 'BTC', 100, 0).bids.reduce((a, b) => a + b, 0)).toBeCloseTo((99.95 * 2 + 99.70 * 5) * 2, 2);
    const row = fromVolume(books[0]!, 10, 20);
    expect(row.partial).toMatchObject({ b10: false, a10: false, b50: true, a50: true });
    expect(row.cost1mBuyBps).toBeNull();
    expect(row.volShare1h).toBe(.5);
  });

  it('marks gaps and rolls candles at the minute boundary', () => {
    const scheduler = new ColumnScheduler();
    expect(scheduler.tick(1000)).toBe('emit');
    expect(scheduler.tick(1100)).toBe('skip');
    expect(scheduler.tick(9000)).toEqual({ gap: [2000, 9000] });
    const candles = new CandleBuilder();
    candles.onTick(59_999, 100, 1000);
    candles.onTick(60_000, 102, 1020);
    expect(candles.candles()).toEqual([{ t: 0, o: 100, h: 100, l: 100, c: 100, v: 1000 },
      { t: 60_000, o: 102, h: 102, l: 102, c: 102, v: 1020 }]);
  });
});

describe('grader data and clock', () => {
  const fixture = (name: string) => readFileSync(new URL(`../../contract/fixtures/${name}.json`, import.meta.url), 'utf-8');

  it('shows data age, preserves the last bundle on 404, and orders levels by distance', async () => {
    const meta = JSON.parse(fixture('meta')), now = meta.run_ended_ms;
    const levels = { ...JSON.parse(fixture('levels_latest')), generated_ms: now };
    const scorecard = { ...JSON.parse(fixture('scorecard')), generated_ms: meta.run_started_ms };
    const smoke = (async () => Response.json({ version: 1, run_ms: meta.run_started_ms, levels, scorecard, meta })) as typeof fetch;
    const live = await loadRemote(smoke, now, undefined, '/fixtures');
    expect(live.state).toBe('ok');
    const forming = async () => Response.json({ version: 1, run_ms: meta.run_started_ms, levels, scorecard,
      meta: { ...meta, watermark_ms: now - 59_999 } });
    const retained = await loadRemote(forming, now, live, '/fixtures');
    expect(retained.state).toBe('offline');
    expect(retained.meta).toBe(live.meta);
    const rows = ladderRows(live.levels!.coins.BTC.levels, live.levels!.coins.BTC.price);
    expect(Math.abs(rows[0]!.distBps)).toBeLessThan(Math.abs(rows.at(-1)!.distBps));
    expect((await loadRemote(smoke, now + 16 * 60_000, undefined, '/fixtures')).state).toBe('stale');
    const missing = (async () => new Response('', { status: 404 })) as typeof fetch;
    const fallback = await loadRemote(missing, now, live, '/fixtures');
    expect(fallback.state).toBe('offline');
    expect(fallback.levels).toBe(live.levels);
  });

  it('rejects a mixed legacy publication and keeps the last coherent bundle', async () => {
    const meta = JSON.parse(fixture('meta')), now = meta.run_ended_ms;
    const levels = { ...JSON.parse(fixture('levels_latest')), generated_ms: now };
    const card = { ...JSON.parse(fixture('scorecard')), generated_ms: meta.run_started_ms };
    const read = (async (url: string) => {
      if (url.endsWith('/bundle.json')) return new Response('', { status: 404 });
      if (url.endsWith('/meta.json')) return Response.json(meta);
      if (url.endsWith('/scorecard.json')) return Response.json({ ...card, generated_ms: card.generated_ms - 60_000 });
      return Response.json(levels);
    }) as typeof fetch;
    const previous = { levels, scorecard: card, meta, state: 'ok' as const };
    const result = await loadRemote(read, now, previous, '/fixtures');
    expect(result.state).toBe('offline');
    expect(result.scorecard).toBe(card);
    expect(gradeUpdatedAt(result)).toBe(now);
  });

  it('uses the live VPS and its episode base, and fails over without rewinding candle history', async () => {
    const meta = JSON.parse(fixture('meta'));
    const now = meta.run_ended_ms;
    const snapshot = (offset: number) => {
      const start = meta.run_started_ms + offset;
      return { version: 1, run_ms: start, meta: { ...meta, run_started_ms: start,
        run_ended_ms: now + offset, watermark_ms: now + offset - 60_000 },
        levels: { ...JSON.parse(fixture('levels_latest')), generated_ms: now + offset },
        scorecard: { ...JSON.parse(fixture('scorecard')), generated_ms: start } };
    };
    const calls: string[] = [];
    let primary: ReturnType<typeof snapshot> | null = snapshot(0);
    const read = (async (url: string) => {
      calls.push(url);
      if (url.startsWith('/live/')) return primary ? Response.json(primary) : new Response('', { status: 503 });
      return Response.json(snapshot(-3 * 60_000));
    }) as typeof fetch;
    const first = await loadRemote(read, now, undefined, '/backup', '/live');
    expect(first.sourceBase).toBe('/live');
    expect(calls).toEqual(['/live/bundle.json']);
    primary = null;
    const retained = await loadRemote(read, now, first, '/backup', '/live');
    expect(retained.state).toBe('offline');
    expect(retained.meta).toBe(first.meta);
    primary = snapshot(-4 * 60_000);
    const fallback = await loadRemote(read, now, undefined, '/backup', '/live');
    expect(fallback.sourceBase).toBe('/backup');
    primary = snapshot(0);
    expect((await loadRemote(read, now, fallback, '/backup', '/live')).sourceBase).toBe('/live');
  });

  it('loads gzip JSONL and treats missing episode days as empty', async () => {
    const row = fixture('episode_row');
    const bytes = new Uint8Array(gzipSync(row.replace(/\n/g, '') + '\n'));
    const get = (async () => new Response(bytes)) as typeof fetch;
    expect(await loadEpisodes('2026-12-06', get, '/fixtures')).toEqual([JSON.parse(row)]);
  });

  it('measures UTC hour-of-week activity against the full sample', () => {
    const monday = Date.UTC(2026, 11, 7);
    const bars: Candle[] = Array.from({ length: 720 }, (_, i) => {
      const t = monday + i * 3_600_000;
      return { t, o: 100, h: utcHourOfWeek(t) === 13 ? 102 : 101, l: 100, c: 100, v: 0 };
    });
    const profile = hourOfWeekProfile(bars);
    expect(profile).toHaveLength(168);
    expect(profile[13]).toBeCloseTo(2, 1);
    expect(sessionLabel(.74)).toBe('quiet');
  });
});

it('decodes recorded venue traffic through the same adapters', async () => {
  const { parse: hyperliquid } = await import('../src/feeds/hyperliquid');
  const adapters = {
    binance_perp: (raw: string, coin: 'BTC' | 'ETH') => binance(raw, { coin, venue: 'binance_perp' }),
    binance_spot: (raw: string, coin: 'BTC' | 'ETH') => binance(raw, { coin, venue: 'binance_spot' }),
    bybit_perp: (raw: string, coin: 'BTC' | 'ETH') => bybit(raw, { coin }),
    okx_perp: (raw: string, coin: 'BTC' | 'ETH') => okx(raw, { coin, scale: coin === 'BTC' ? .01 : .1 }),
    bybit_spot: (raw: string, coin: 'BTC' | 'ETH') => bybit(raw, { coin, venue: 'bybit_spot' }),
    okx_spot: (raw: string, coin: 'BTC' | 'ETH') => okx(raw, { coin, scale: 1, venue: 'okx_spot' }),
    bitget_perp: (raw: string, coin: 'BTC' | 'ETH') => bitget(raw, { coin }),
    coinbase_spot: (raw: string, coin: 'BTC' | 'ETH') => coinbase(raw, { coin }),
    hyperliquid_perp: (raw: string, coin: 'BTC' | 'ETH') => hyperliquid(raw, { coin }),
    deribit_perp: (raw: string, coin: 'BTC' | 'ETH') => deribit(raw, { coin }),
    kraken_spot: (raw: string, coin: 'BTC' | 'ETH') => kraken(raw, { coin }),
    // Bitfinex chanIds come from the recorded `subscribed` rows, so one session serves the whole file.
    bitfinex_spot: (() => {
      const session = bitfinex.session();
      return (raw: string, coin: 'BTC' | 'ETH') => bitfinex.parse(raw, { coin, session });
    })(),
  };
  for (const [name, parse] of Object.entries(adapters)) {
    const url = new URL(`./fixtures/raw/${name}.jsonl`, import.meta.url);
    const lines = readFileSync(url, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const line of lines) {
      const { coin, kind, m } = JSON.parse(line);
      const parsed = parse(JSON.stringify(m), coin);
      // `meta` rows are replies, heartbeats and subscription acks that the adapters read but do not emit.
      if (kind === 'meta') continue;
      expect(parsed.some(event => event.coin === coin && event.kind === kind && event.venue === name), [name, coin, kind].join(' ')).toBe(true);
    }
  }
});

describe('depth quantity validation', () => {
  it('requires resync on a missing Bybit size and deletes on a genuine zero', () => {
    const book = new VenueBook('bybit_spot');
    const event = (u: number, size: unknown) => bybit(JSON.stringify({
      topic: 'orderbook.200.BTCUSDT', type: u === 1 ? 'snapshot' : 'delta', ts: u,
      data: { u, b: [[99, size]], a: u === 1 ? [[101, '1']] : [] },
    }), { coin, venue: 'bybit_spot' })[0] as BookMsg;
    book.apply(event(1, '2'));
    expect(event(2, null).bids).toEqual([]);
    expect(book.apply(event(2, null))).toBe('gap');
    expect(book.needsSnapshot).toBe(true);
    expect(book.apply(event(3, '  '))).toBe('gap');
    book.apply(event(1, '2'));
    expect(book.bestBid()).toBe(99);
    book.apply(event(4, '0'));
    expect(book.bestBid()).toBeNull();
  });

  it('only explicit zero counts and delete actions remove Bitfinex and Deribit levels', () => {
    const session = bitfinex.session();
    session.chans.set(1, 'book');
    const bf = (n: unknown) => bitfinex.parse(JSON.stringify([1, [100, n, 1]]), { coin, session })[0] as BookMsg;
    expect(bf(null).bids).toEqual([]);
    expect(bf(false).bids).toEqual([]);
    expect(bf(0).bids).toEqual([[100, 0]]);
    const msg = deribit(JSON.stringify({ method: 'subscription', params: { channel: 'book.BTC-PERPETUAL.100ms',
      data: { type: 'change', bids: [['change', 100, null], ['new', 99, ' '], ['delete', 98]], asks: [] },
    }}), { coin })[0] as BookMsg;
    expect(msg.bids).toEqual([[98, 0]]);
  });

  it('discards empty Kraken quantity strings', () => {
    const msg = kraken(JSON.stringify({ channel: 'book', type: 'update', data: [{ symbol: 'BTC/USD',
      bids: [{ price: 100, qty: ' ' }, { price: 99, qty: 0 }], asks: [] }] }), { coin })[0] as BookMsg;
    expect(msg.bids).toEqual([[99, 0]]);
  });
});
