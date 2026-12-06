import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as okx from '../src/feeds/okx';
import * as bybit from '../src/feeds/bybit';
import * as bitget from '../src/feeds/bitget';
import type { BookMsg, FeedEvent } from '../src/feeds/types';
import { VenueBook } from '../src/book/venueBook';
import { fetchVenueKlines } from '../src/engine/candles';
import { VENUES } from '../src/config';
import type { VenueId } from '../src/types';

const rows = (name: string) => readFileSync(new URL(`./fixtures/raw/${name}.jsonl`, import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line) as { coin: 'BTC' | 'ETH'; kind: string; m: unknown });

const parsers: Record<string, (raw: string) => FeedEvent[]> = {
  okx_spot: raw => okx.parse(raw, { coin: 'BTC', scale: 1, venue: 'okx_spot' }),
  bybit_spot: raw => bybit.parse(raw, { coin: 'BTC', venue: 'bybit_spot' }),
  bitget_perp: raw => bitget.parse(raw, { coin: 'BTC' }),
};

describe.each(Object.keys(parsers))('%s fixture replay', name => {
  const parse = parsers[name]!;
  const events = rows(name).flatMap(r => parse(JSON.stringify(r.m)));

  it('yields a snapshot, deltas and trades tagged with the venue', () => {
    expect(events.every(e => e.venue === name && e.coin === 'BTC')).toBe(true);
    expect(events.filter(e => e.kind === 'snapshot')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'delta').length).toBeGreaterThanOrEqual(5);
    expect(events.filter(e => e.kind === 'trade').length).toBeGreaterThanOrEqual(5);
  });

  it('reports trade sides as the taker and notional as price x base size', () => {
    const raw = rows(name).filter(r => r.kind === 'trade').flatMap(r => {
      const m = r.m as { data: Record<string, string>[] };
      return m.data.map(d => ({ px: +(d.px ?? d.price ?? d.p!), sz: +(d.sz ?? d.size ?? d.v!),
        side: (d.side ?? d.S!).toLowerCase() }));
    });
    const trades = events.flatMap(e => e.kind === 'trade' ? [e] : []);
    expect(trades).toHaveLength(raw.length);
    trades.forEach((t, i) => {
      expect(t.side).toBe(raw[i]!.side);
      expect(t.usd).toBeCloseTo(raw[i]!.px * raw[i]!.sz, 6);
    });
  });

  it('replays through the book: the snapshot is accepted, deltas stay in sync, and the book is ready', () => {
    const book = new VenueBook(name as VenueId);
    const verdicts = events.flatMap(e => e.kind === 'snapshot' || e.kind === 'delta' ? [book.apply(e)] : []);
    expect(verdicts).toEqual(verdicts.map(() => 'ok'));
    expect(book.ready).toBe(true);
    expect(book.bestBid()!).toBeLessThan(book.bestAsk()!);
  });
});

describe('sync rules', () => {
  const msg = (venue: VenueId, o: Partial<BookMsg>): BookMsg => ({ kind: 'delta', venue, coin: 'BTC', t: 1,
    bids: [[99, 1]], asks: [[101, 1]], ...o });

  it('OKX spot needs prevSeqId to match, like OKX perp', () => {
    const book = new VenueBook('okx_spot');
    expect(book.apply(msg('okx_spot', { kind: 'snapshot', seq: 10, prevSeq: -1 }))).toBe('ok');
    expect(book.apply(msg('okx_spot', { seq: 12, prevSeq: 10 }))).toBe('ok');
    expect(book.apply(msg('okx_spot', { seq: 20, prevSeq: 15 }))).toBe('gap');
    expect(book.needsSnapshot).toBe(true);
  });

  it('Bybit spot takes u + 1, ignores a stale u and gaps on a skipped u', () => {
    const book = new VenueBook('bybit_spot');
    expect(book.apply(msg('bybit_spot', { kind: 'snapshot', seq: 100 }))).toBe('ok');
    expect(book.apply(msg('bybit_spot', { seq: 101 }))).toBe('ok');
    expect(book.apply(msg('bybit_spot', { seq: 101 }))).toBe('ignored');
    expect(book.apply(msg('bybit_spot', { seq: 103 }))).toBe('gap');
    expect(book.needsSnapshot).toBe(true);
  });

  it('Bitget needs an increasing seq, else gap', () => {
    const book = new VenueBook('bitget_perp');
    expect(book.apply(msg('bitget_perp', { kind: 'snapshot', seq: 1000 }))).toBe('ok');
    expect(book.apply(msg('bitget_perp', { seq: 1500 }))).toBe('ok');
    expect(book.apply(msg('bitget_perp', { seq: 1400 }))).toBe('gap');
    expect(book.needsSnapshot).toBe(true);
  });
});

describe('R22 book coverage by venue type', () => {
  const snap = (venue: VenueId): BookMsg => ({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1,
    bids: [[99, 1], [98, 1], [97, 1]], asks: [[101, 1], [102, 1], [103, 1]] });

  it.each(['bybit_spot', 'bybit_perp'] as const)('%s: a delta that adds a new outer level and deletes the old edge moves coverage', venue => {
    const book = new VenueBook(venue);
    book.apply(snap(venue));
    expect(book.coverage()).toEqual({ bid: 97, ask: 103 });
    book.apply({ ...snap(venue), kind: 'delta', seq: 2, bids: [[96, 1], [97, 0]], asks: [[104, 1], [103, 0]] });
    expect(book.coverage()).toEqual({ bid: 96, ask: 104 });
    // Price drifts away: the outer levels are removed and the coverage follows the live edge inward.
    book.apply({ ...snap(venue), kind: 'delta', seq: 3, bids: [[96, 0], [98, 0]], asks: [[104, 0], [102, 0]] });
    expect(book.coverage()).toEqual({ bid: 99, ask: 101 });
  });

  it.each(['okx_spot', 'bitget_perp', 'hyperliquid_perp', 'coinbase_spot'] as const)('%s uses the live edge', venue => {
    const book = new VenueBook(venue);
    book.apply(snap(venue));
    expect(book.coverage()).toEqual({ bid: 97, ask: 103 });
    book.apply({ ...snap(venue), kind: venue === 'hyperliquid_perp' || venue === 'coinbase_spot' ? 'snapshot' : 'delta',
      seq: 2, prevSeq: 1, bids: [[96, 1]], asks: [[104, 1]] });
    expect(book.coverage()).toEqual({ bid: 96, ask: 104 });
  });

  it.each(['binance_perp', 'binance_spot'] as const)('%s keeps the snapshot edge', venue => {
    const book = new VenueBook(venue);
    book.apply(snap(venue));
    book.apply({ ...snap(venue), kind: 'delta', firstSeq: 1, seq: 2, prevSeq: 1, bids: [[50, 1], [97, 0]], asks: [[200, 1], [103, 0]] });
    expect(book.coverage()).toEqual({ bid: 97, ask: 103 });
  });
});

describe('VENUES order and labels', () => {
  it('lists perps then spot in strip-lane order with spec labels', () => {
    expect(VENUES.map(v => [v.id, v.label, v.kind, v.quote])).toEqual([
      ['binance_perp', 'Binance perp', 'perp', 'USDT'],
      ['bybit_perp', 'Bybit perp', 'perp', 'USDT'],
      ['okx_perp', 'OKX perp', 'perp', 'USDT'],
      ['bitget_perp', 'Bitget perp', 'perp', 'USDT'],
      ['deribit_perp', 'Deribit perp', 'perp', 'USD'],
      ['hyperliquid_perp', 'Hyperliquid perp', 'perp', 'USDC'],
      ['binance_spot', 'Binance spot', 'spot', 'USDT'],
      ['bybit_spot', 'Bybit spot', 'spot', 'USDT'],
      ['okx_spot', 'OKX spot', 'spot', 'USDT'],
      ['coinbase_spot', 'Coinbase', 'spot', 'USD'],
      ['kraken_spot', 'Kraken', 'spot', 'USD'],
      ['bitfinex_spot', 'Bitfinex', 'spot', 'USD'],
    ]);
  });
});

describe('Bitget klines', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body));
  const row = (t: number) => [String(t), '100', '102', '99', '101', '5', '505'];

  it('pages back from the newest bar with endTime and returns quote volume', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(String(url));
      const u = new URL(String(url));
      const limit = Number(u.searchParams.get('limit'));
      const end = u.searchParams.get('endTime');
      const top = end ? Number(end) : 10_000 * 60_000;
      return json({ code: '00000', data: Array.from({ length: limit }, (_, i) => row(top - (limit - 1 - i) * 60_000)) });
    }) as unknown as typeof fetch;
    const candles = await fetchVenueKlines('bitget_perp', 'BTC', '1m', 1500, fetchFn);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('api.bitget.com/api/v2/mix/market/candles');
    expect(urls[0]).toContain('symbol=BTCUSDT');
    expect(urls[0]).toContain('productType=USDT-FUTURES');
    expect(urls[0]).toContain('granularity=1m');
    expect(urls[0]).toContain('limit=1000');
    expect(urls[1]).toContain('limit=500');
    expect(urls[1]).toContain(`endTime=${10_000 * 60_000 - 999 * 60_000 - 1}`);
    expect(candles).toHaveLength(1500);
    expect(candles[0]!.t).toBeLessThan(candles.at(-1)!.t);
    expect(candles[0]).toMatchObject({ o: 100, h: 102, l: 99, c: 101, v: 505 });
  });

  it('uses the 1H granularity for hourly bars in one page', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(String(url));
      return json({ code: '00000', data: Array.from({ length: 720 }, (_, i) => row(i * 3_600_000)) });
    }) as unknown as typeof fetch;
    const candles = await fetchVenueKlines('bitget_perp', 'ETH', '1h', 720, fetchFn);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('granularity=1H');
    expect(urls[0]).toContain('symbol=ETHUSDT');
    expect(candles).toHaveLength(720);
  });

  it('rejects a non-success code', async () => {
    const fetchFn = (async () => json({ code: '40053', msg: 'bad', data: null })) as unknown as typeof fetch;
    await expect(fetchVenueKlines('bitget_perp', 'BTC', '1m', 10, fetchFn)).rejects.toThrow(/Invalid candle payload/);
  });
});
