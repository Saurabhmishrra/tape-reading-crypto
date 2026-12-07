import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as deribit from '../src/feeds/deribit';
import { crc32 } from '../src/book/checksum';
import * as kraken from '../src/feeds/kraken';
import * as bitfinex from '../src/feeds/bitfinex';
import type { BookMsg, FeedEvent } from '../src/feeds/types';
import { VenueBook } from '../src/book/venueBook';
import { GapReconnect } from '../src/engine/backoff';
import { VENUES } from '../src/config';
import type { VenueId } from '../src/types';

type Row = { coin: 'BTC' | 'ETH'; kind: string; m: any };
const rows = (name: string) => readFileSync(new URL(`./fixtures/raw/${name}.jsonl`, import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line) as Row);
const apply = (book: VenueBook, events: FeedEvent[]) =>
  events.flatMap(e => e.kind === 'snapshot' || e.kind === 'delta' ? [book.apply(e)] : []);
const msg = (venue: VenueId, o: Partial<BookMsg>): BookMsg => ({ kind: 'delta', venue, coin: 'BTC', t: 1,
  bids: [[99, 1]], asks: [[101, 1]], ...o });

describe('Deribit perp', () => {
  const parse = (r: Row) => deribit.parse(JSON.stringify(r.m), { coin: 'BTC' });
  const events = rows('deribit_perp').flatMap(parse);

  it('replays the recorded stream: one snapshot, linked deltas, trades, nothing from the RPC replies or heartbeat', () => {
    expect(rows('deribit_perp').filter(r => r.kind === 'meta').flatMap(parse)).toEqual([]);
    expect(events.every(e => e.venue === 'deribit_perp' && e.coin === 'BTC')).toBe(true);
    expect(events.filter(e => e.kind === 'snapshot')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'delta').length).toBeGreaterThanOrEqual(5);
    expect(events.filter(e => e.kind === 'trade').length).toBeGreaterThanOrEqual(5);
    expect(events.filter(e => e.kind === 'liquidation')).toHaveLength(0);
    const book = new VenueBook('deribit_perp');
    // The archived fixture has been reserialized, which removes Kraken's original decimal scale.
    const verdicts = apply(book, events.map(event => event.kind === 'snapshot' || event.kind === 'delta'
      ? { ...event, checksum: undefined } : event));
    expect(verdicts).toEqual(verdicts.map(() => 'ok'));
    expect(book.ready).toBe(true);
    expect(book.bestBid()!).toBeLessThan(book.bestAsk()!);
  });

  it('turns USD amounts into coin size and keeps the USD notional', () => {
    const raw = rows('deribit_perp').filter(r => r.kind === 'trade').flatMap(r => r.m.params.data as any[]);
    const trades = events.flatMap(e => e.kind === 'trade' ? [e] : []);
    expect(trades).toHaveLength(raw.length);
    trades.forEach((t, i) => {
      expect(t.px).toBe(raw[i].price);
      expect(t.usd).toBeCloseTo(raw[i].amount, 6);
      expect(t.side).toBe(raw[i].direction);
      expect(t.id).toBe(raw[i].trade_id);
    });
    const snap = rows('deribit_perp').find(r => r.kind === 'snapshot')!.m.params.data;
    const first = events.find(e => e.kind === 'snapshot') as BookMsg;
    const [action, price, amount] = snap.bids[0];
    expect(action).toBe('new');
    expect(first.bids[0]).toEqual([price, amount / price]);
    // size x price returns the venue's USD amount
    expect(first.bids[0]![0] * first.bids[0]![1]).toBeCloseTo(amount as number, 6);
  });

  it('chains change_id: seq is change_id, prevSeq is prev_change_id', () => {
    const ds = events.filter((e): e is BookMsg => e.kind === 'delta');
    const snap = events.find((e): e is BookMsg => e.kind === 'snapshot')!;
    expect(snap.seq).toBeGreaterThan(0);
    expect(ds[0]!.prevSeq).toBe(snap.seq);
    expect(ds[1]!.prevSeq).toBe(ds[0]!.seq);
  });

  it('maps delete to size 0', () => {
    const out = deribit.parse(JSON.stringify({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'book.BTC-PERPETUAL.100ms',
      data: { timestamp: 5, type: 'change', change_id: 11, prev_change_id: 10, instrument_name: 'BTC-PERPETUAL',
        bids: [['delete', 100, 0], ['change', 99, 500]], asks: [['new', 102, 1020]] } } }), { coin: 'BTC' });
    expect(out).toMatchObject([{ kind: 'delta', seq: 11, prevSeq: 10, bids: [[100, 0], [99, 500 / 99]], asks: [[102, 10]] }]);
  });

  it('drops the other coin and other channels', () => {
    const trade = rows('deribit_perp').find(r => r.kind === 'trade')!;
    expect(deribit.parse(JSON.stringify(trade.m), { coin: 'ETH' })).toEqual([]);
    expect(deribit.parse('not json', { coin: 'BTC' })).toEqual([]);
  });

  describe('liquidation flag', () => {
    const real = rows('deribit_perp').find(r => r.kind === 'trade')!.m.params.data[0];
    const wire = (flag: string | undefined, direction: 'buy' | 'sell') => JSON.stringify({ jsonrpc: '2.0', method: 'subscription',
      params: { channel: 'trades.BTC-PERPETUAL.100ms', data: [{ ...real, direction, amount: 20_000, price: 50_000,
        ...(flag ? { liquidation: flag } : {}) }] } });
    const liqs = (flag: string | undefined, direction: 'buy' | 'sell') =>
      deribit.parse(wire(flag, direction), { coin: 'BTC' }).flatMap(e => e.kind === 'liquidation' ? [e] : []);

    it('emits no liquidation without the flag, and still emits the trade', () => {
      expect(liqs(undefined, 'buy')).toEqual([]);
      expect(deribit.parse(wire(undefined, 'buy'), { coin: 'BTC' }).filter(e => e.kind === 'trade')).toHaveLength(1);
    });
    // Liq.side is the liquidated position, as Binance (SELL -> long), Bybit (Buy -> long) and OKX (posSide) emit it.
    it('M: the maker was liquidated, so the maker side is opposite to the taker direction', () => {
      // taker buys -> maker was selling -> a long being closed
      expect(liqs('M', 'buy')).toMatchObject([{ side: 'long', px: 50_000, usd: 20_000 }]);
      expect(liqs('M', 'sell')).toMatchObject([{ side: 'short', usd: 20_000 }]);
    });
    it('T: the taker was liquidated, on the direction side', () => {
      // taker sells -> a long being closed
      expect(liqs('T', 'sell')).toMatchObject([{ side: 'long', usd: 20_000 }]);
      expect(liqs('T', 'buy')).toMatchObject([{ side: 'short', usd: 20_000 }]);
    });
    it('MT: both sides were liquidated, so both are emitted, alongside one trade', () => {
      const out = deribit.parse(wire('MT', 'buy'), { coin: 'BTC' });
      expect(out.filter(e => e.kind === 'trade')).toHaveLength(1);
      const l = out.flatMap(e => e.kind === 'liquidation' ? [e] : []);
      expect(l.map(x => x.side).sort()).toEqual(['long', 'short']);
      expect(l.every(x => Math.abs(x.usd - 20_000) < 1e-6 && x.px === 50_000)).toBe(true);
    });
  });

  it('answers a heartbeat test_request with public/test and nothing else', () => {
    const request = rows('deribit_perp').find(r => r.m.method === 'heartbeat')!;
    const answer = JSON.parse(deribit.reply(JSON.stringify(request.m))!);
    expect(answer).toMatchObject({ jsonrpc: '2.0', method: 'public/test' });
    expect(typeof answer.id).toBe('number');
    expect(deribit.reply(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { type: 'heartbeat' } }))).toBeNull();
    expect(deribit.reply(JSON.stringify(rows('deribit_perp')[0]!.m))).toBeNull();
  });

  it('subscribes to both channels and sets a 30 s heartbeat', () => {
    const sent: any[] = [];
    deribit.subscribe({ send: (s: string) => sent.push(JSON.parse(s)) } as unknown as WebSocket, 'ETH');
    expect(sent.find(s => s.method === 'public/set_heartbeat').params).toEqual({ interval: 30 });
    expect(sent.find(s => s.method === 'public/subscribe').params.channels)
      .toEqual(['trades.ETH-PERPETUAL.100ms', 'book.ETH-PERPETUAL.100ms']);
    expect(deribit.urls()).toBe('wss://www.deribit.com/ws/api/v2');
  });

  it('sync: change chained on prev_change_id is ok, a skipped change is a gap', () => {
    const book = new VenueBook('deribit_perp');
    expect(book.apply(msg('deribit_perp', { kind: 'snapshot', seq: 100 }))).toBe('ok');
    expect(book.apply(msg('deribit_perp', { seq: 120, prevSeq: 100 }))).toBe('ok');
    expect(book.apply(msg('deribit_perp', { seq: 150, prevSeq: 130 }))).toBe('gap');
    expect(book.needsSnapshot).toBe(true);
    expect(book.apply(msg('deribit_perp', { seq: 151, prevSeq: 150 }))).toBe('ignored');
  });
});

describe('Kraken spot', () => {
  const parse = (r: Row) => kraken.parse(JSON.stringify(r.m), { coin: 'BTC' });
  const events = rows('kraken_spot').flatMap(parse);

  it('replays the recorded stream and stays in sync without any sequence', () => {
    expect(rows('kraken_spot').filter(r => r.kind === 'meta').flatMap(parse)).toEqual([]);
    expect(events.every(e => e.venue === 'kraken_spot' && e.coin === 'BTC')).toBe(true);
    expect(events.filter(e => e.kind === 'snapshot')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'delta').length).toBeGreaterThanOrEqual(5);
    const book = new VenueBook('kraken_spot');
    // The archived fixture has been reserialized, which removes Kraken's original decimal scale.
    const verdicts = apply(book, events.map(event => event.kind === 'snapshot' || event.kind === 'delta'
      ? { ...event, checksum: undefined } : event));
    expect(verdicts).toEqual(verdicts.map(() => 'ok'));
    expect(book.ready).toBe(true);
    expect(book.bestBid()!).toBeLessThan(book.bestAsk()!);
  });

  it('reports the taker side and price x qty as notional', () => {
    const raw = rows('kraken_spot').filter(r => r.kind === 'trade').flatMap(r => r.m.data as any[]);
    const trades = events.flatMap(e => e.kind === 'trade' ? [e] : []);
    expect(trades).toHaveLength(raw.length);
    trades.forEach((t, i) => {
      expect(t.side).toBe(raw[i].side);
      expect(t.usd).toBeCloseTo(raw[i].price * raw[i].qty, 6);
      expect(t.t).toBe(Date.parse(raw[i].timestamp));
      expect(t.id).toBe(String(raw[i].trade_id));
    });
  });

  it('qty 0 deletes a level', () => {
    const book = new VenueBook('kraken_spot');
    const wire = (type: string, bids: any[], asks: any[], finalBook: string) => kraken.parse(JSON.stringify({ channel: 'book', type,
      data: [{ symbol: 'BTC/USD', bids, asks, checksum: crc32(finalBook), timestamp: '2026-12-06T19:29:00.841879Z' }] }), { coin: 'BTC' });
    apply(book, wire('snapshot', [{ price: 99, qty: 1 }, { price: 98, qty: 2 }], [{ price: 101, qty: 1 }, { price: 102, qty: 3 }], '10111023991982'));
    expect(book.levels('bid')).toEqual([[99, 1], [98, 2]]);
    expect(apply(book, wire('update', [{ price: 99, qty: 0 }], [{ price: 102, qty: 0.00000000 }, { price: 103, qty: 4 }], '10111034982'))).toEqual(['ok']);
    expect(book.levels('bid')).toEqual([[98, 2]]);
    expect(book.levels('ask')).toEqual([[101, 1], [103, 4]]);
  });

  it('preserves wire decimals and requests a rebase after a missed top-level delete', () => {
    const wire = (type: string, bids: string, asks: string, sum: number) => kraken.parse(
      `{"channel":"book","type":"${type}","data":[{"symbol":"BTC/USD","timestamp":"2026-12-06T19:29:00Z","bids":${bids},"asks":${asks},"checksum":${sum}}]}`,
      { coin: 'BTC' });
    const snap = wire('snapshot', '[{"price":99.00,"qty":0.030000},{"price":98.00,"qty":0.020000}]',
      '[{"price":101.00,"qty":0.050000}]', 2874675262);
    const stale = new VenueBook('kraken_spot'), good = new VenueBook('kraken_spot');
    expect(apply(stale, snap)).toEqual(['ok']);
    good.restore(stale.snapshot());
    expect(apply(good, wire('update', '[{"price":99.00,"qty":0.000000}]', '[]', 973287447))).toEqual(['ok']);
    const fresh = wire('update', '[]', '[{"price":101.00,"qty":0.050000}]', 973287447);
    expect(apply(good, fresh)).toEqual(['ok']);
    expect(apply(stale, fresh)).toEqual(['checksum']);
    expect(stale.ready).toBe(false);
    expect(apply(stale, fresh)).toEqual(['ignored']);
    expect(apply(stale, snap)).toEqual(['ok']);
  });

  it('ignores trade snapshots, other symbols and non-data channels', () => {
    const trade = rows('kraken_spot').find(r => r.kind === 'trade')!.m;
    expect(kraken.parse(JSON.stringify({ ...trade, type: 'snapshot' }), { coin: 'BTC' })).toEqual([]);
    expect(kraken.parse(JSON.stringify(trade), { coin: 'ETH' })).toEqual([]);
    expect(kraken.parse('{"channel":"heartbeat"}', { coin: 'BTC' })).toEqual([]);
  });

  it('subscribes to book depth 1000 and trade without a snapshot, and pings with a method message', () => {
    const sent: any[] = [];
    kraken.subscribe({ send: (s: string) => sent.push(JSON.parse(s)) } as unknown as WebSocket, 'ETH');
    expect(sent).toEqual([
      { method: 'subscribe', params: { channel: 'book', symbol: ['ETH/USD'], depth: 1000 } },
      { method: 'subscribe', params: { channel: 'trade', symbol: ['ETH/USD'], snapshot: false } },
    ]);
    expect(JSON.parse(kraken.ping())).toEqual({ method: 'ping' });
  });

  it('keeps only the 1000 levels nearest the mid: an inner insert pushes the outermost out', () => {
    const book = new VenueBook('kraken_spot');
    const bids = Array.from({ length: 1000 }, (_, i) => [50_000 - i, 1] as [number, number]);
    const asks = Array.from({ length: 1000 }, (_, i) => [50_001 + i, 1] as [number, number]);
    book.apply(msg('kraken_spot', { kind: 'snapshot', bids, asks }));
    expect(book.coverage()).toEqual({ bid: 49_001, ask: 51_000 });
    // a level inside the book pushes the outermost one out
    book.apply(msg('kraken_spot', { bids: [[49_999.5, 2]], asks: [[50_001.5, 2]] }));
    expect(book.levels('bid')).toHaveLength(1000);
    expect(book.levels('ask')).toHaveLength(1000);
    expect(book.coverage()).toEqual({ bid: 49_002, ask: 50_999 });
    // a level beyond the edge of a full book is not kept
    book.apply(msg('kraken_spot', { bids: [[10_000, 5]], asks: [[90_000, 5]] }));
    expect(book.coverage()).toEqual({ bid: 49_002, ask: 50_999 });
    // a delete from the front lets the outer edge stay put
    book.apply(msg('kraken_spot', { bids: [[50_000, 0]], asks: [[50_001, 0]] }));
    expect(book.levels('bid')).toHaveLength(999);
    expect(book.coverage()).toEqual({ bid: 49_002, ask: 50_999 });
  });

  it('applies no depth cap to venues that delete levels themselves', () => {
    const book = new VenueBook('bitfinex_spot');
    const bids = Array.from({ length: 300 }, (_, i) => [50_000 - i, 1] as [number, number]);
    book.apply(msg('bitfinex_spot', { kind: 'snapshot', bids, asks: [[50_001, 1]] }));
    expect(book.levels('bid')).toHaveLength(300);
  });
});

describe('Bitfinex spot', () => {
  const replay = (name = 'bitfinex_spot') => {
    const session = bitfinex.session();
    return rows(name).flatMap(r => bitfinex.parse(JSON.stringify(r.m), { coin: 'BTC', session }));
  };
  const events = replay();

  it('replays the recorded stream, with interleaved channels, in sync', () => {
    expect(events.every(e => e.venue === 'bitfinex_spot' && e.coin === 'BTC')).toBe(true);
    expect(events.filter(e => e.kind === 'snapshot')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'delta').length).toBeGreaterThanOrEqual(5);
    expect(events.filter(e => e.kind === 'trade').length).toBeGreaterThanOrEqual(5);
    const book = new VenueBook('bitfinex_spot');
    const verdicts = apply(book, events);
    expect(verdicts).toEqual(verdicts.map(() => 'ok'));
    expect(book.ready).toBe(true);
    expect(book.bestBid()!).toBeLessThan(book.bestAsk()!);
  });

  it('reads trades from te only, with amount > 0 as a taker buy and notional price x |amount|', () => {
    const te = rows('bitfinex_spot').filter(r => r.kind === 'trade').map(r => r.m[2] as number[]);
    const trades = events.flatMap(e => e.kind === 'trade' ? [e] : []);
    expect(rows('bitfinex_spot').some(r => r.m[1] === 'tu')).toBe(true);
    expect(rows('bitfinex_spot').some(r => Array.isArray(r.m) && Array.isArray(r.m[1]) && r.m[1].length > 5 && r.m[1][0].length === 4)).toBe(true);
    expect(trades).toHaveLength(te.length);
    trades.forEach((t, i) => {
      const [id, mts, amount, price] = te[i]!;
      expect(t).toMatchObject({ t: mts, px: price, side: amount! > 0 ? 'buy' : 'sell', id: String(id) });
      expect(t.usd).toBeCloseTo(price! * Math.abs(amount!), 6);
    });
  });

  it('uses count 0 to delete and the amount sign to choose the side', () => {
    const session = bitfinex.session();
    const p = (m: unknown) => bitfinex.parse(JSON.stringify(m), { coin: 'BTC', session });
    p({ event: 'subscribed', channel: 'book', chanId: 7, symbol: 'tBTCUSD', prec: 'P0', freq: 'F0', len: '250' });
    expect(p([7, [[100, 1, 0.5], [99, 2, 1.5], [101, 1, -2], [102, 3, -1]]])).toMatchObject([{ kind: 'snapshot',
      bids: [[100, 0.5], [99, 1.5]], asks: [[101, 2], [102, 1]] }]);
    expect(p([7, [101, 0, -1]])).toMatchObject([{ kind: 'delta', bids: [], asks: [[101, 0]] }]);
    expect(p([7, [100, 0, 1]])).toMatchObject([{ kind: 'delta', bids: [[100, 0]], asks: [] }]);
    expect(p([7, [98, 1, 0.25]])).toMatchObject([{ kind: 'delta', bids: [[98, 0.25]], asks: [] }]);
    expect(p([7, [103, 4, -0.75]])).toMatchObject([{ kind: 'delta', bids: [], asks: [[103, 0.75]] }]);
  });

  it('keeps the chanId map straight when the channels are interleaved, in either order', () => {
    const session = bitfinex.session();
    const p = (m: unknown) => bitfinex.parse(JSON.stringify(m), { coin: 'BTC', session });
    // trades subscribed first with a low id, then a book with a high id; book traffic is not mistaken for trades
    p({ event: 'subscribed', channel: 'trades', chanId: 900, symbol: 'tBTCUSD' });
    expect(p([901, [100, 1, 0.5]])).toEqual([]); // book chanId not yet known: ignored
    p({ event: 'subscribed', channel: 'book', chanId: 901, symbol: 'tBTCUSD', prec: 'P0', freq: 'F0', len: '250' });
    expect(p([901, [[100, 1, 0.5], [101, 1, -0.5]]])).toMatchObject([{ kind: 'snapshot' }]);
    expect(p([900, 'te', [5, 1_700_000_000_000, 0.1, 100]])).toMatchObject([{ kind: 'trade', side: 'buy', px: 100 }]);
    expect(p([901, [100, 2, 0.7]])).toMatchObject([{ kind: 'delta' }]);
    expect(p([900, 'te', [6, 1_700_000_000_001, -0.2, 100.5]])).toMatchObject([{ kind: 'trade', side: 'sell', usd: 20.1 }]);
    // the opposite assignment on the same parser state
    const other = bitfinex.session();
    const q = (m: unknown) => bitfinex.parse(JSON.stringify(m), { coin: 'BTC', session: other });
    q({ event: 'subscribed', channel: 'book', chanId: 2, symbol: 'tBTCUSD' });
    q({ event: 'subscribed', channel: 'trades', chanId: 3, symbol: 'tBTCUSD' });
    expect(q([3, 'te', [9, 1_700_000_000_000, 1, 100]])).toMatchObject([{ kind: 'trade' }]);
    expect(q([2, [[100, 1, 0.5]]])).toMatchObject([{ kind: 'snapshot' }]);
  });

  it('forgets the map on a new session (reconnect): old chanIds mean nothing', () => {
    const old = bitfinex.session();
    bitfinex.parse(JSON.stringify({ event: 'subscribed', channel: 'trades', chanId: 5, symbol: 'tBTCUSD' }), { coin: 'BTC', session: old });
    const fresh = bitfinex.session();
    expect(bitfinex.parse(JSON.stringify([5, 'te', [1, 1_700_000_000_000, 1, 100]]), { coin: 'BTC', session: fresh })).toEqual([]);
    expect(bitfinex.parse(JSON.stringify([5, 'te', [1, 1_700_000_000_000, 1, 100]]), { coin: 'BTC', session: old })).toHaveLength(1);
  });

  it('ignores tu, the trade snapshot and the other coin; a hb on the book is an empty delta that keeps the book live', () => {
    const session = bitfinex.session();
    const p = (m: unknown, coin: 'BTC' | 'ETH' = 'BTC') => bitfinex.parse(JSON.stringify(m), { coin, session });
    p({ event: 'subscribed', channel: 'trades', chanId: 1, symbol: 'tBTCUSD' });
    p({ event: 'subscribed', channel: 'book', chanId: 2, symbol: 'tBTCUSD' });
    p({ event: 'subscribed', channel: 'book', chanId: 3, symbol: 'tETHUSD' });
    expect(p([1, 'tu', [1, 1_700_000_000_000, 1, 100]])).toEqual([]);
    expect(p([1, [[1, 1_700_000_000_000, 1, 100]]])).toEqual([]);
    expect(p([1, 'hb'])).toEqual([]);
    expect(p([3, [100, 1, 1]])).toEqual([]);
    expect(p([2, 'hb'])).toMatchObject([{ kind: 'delta', bids: [], asks: [], timestamp: 'receipt' }]);
    expect(p('garbage' as unknown)).toEqual([]);
  });

  it('stamps book messages with receipt time and has no sequence', () => {
    const book = events.filter((e): e is BookMsg => e.kind === 'snapshot' || e.kind === 'delta');
    expect(book.every(b => b.timestamp === 'receipt' && b.seq === undefined)).toBe(true);
  });

  it('flags the info code that asks clients to reconnect, and subscribes with len 250 and no REST', () => {
    expect(bitfinex.wantsReconnect('{"event":"info","code":20051,"msg":"Stop/Restart Websocket Server"}')).toBe(true);
    expect(bitfinex.wantsReconnect(JSON.stringify(rows('bitfinex_spot')[0]!.m))).toBe(false);
    const sent: any[] = [];
    bitfinex.subscribe({ send: (s: string) => sent.push(JSON.parse(s)) } as unknown as WebSocket, 'ETH');
    expect(sent).toEqual([
      { event: 'subscribe', channel: 'book', symbol: 'tETHUSD', prec: 'P0', freq: 'F0', len: '250' },
      { event: 'subscribe', channel: 'trades', symbol: 'tETHUSD' },
    ]);
    expect(bitfinex.urls()).toBe('wss://api-pub.bitfinex.com/ws/2');
  });

  it('sync: no sequence, so every delta after a snapshot is accepted and one before it is ignored', () => {
    const book = new VenueBook('bitfinex_spot');
    expect(book.apply(msg('bitfinex_spot', { t: 5 }))).toBe('ignored');
    expect(book.apply(msg('bitfinex_spot', { kind: 'snapshot' }))).toBe('ok');
    expect(book.apply(msg('bitfinex_spot', { bids: [[99, 0]] }))).toBe('ok');
    // a crossed book is still caught
    expect(book.apply(msg('bitfinex_spot', { bids: [[105, 1]] }))).toBe('gap');
  });

  it('sync: Kraken is the same', () => {
    const book = new VenueBook('kraken_spot');
    expect(book.apply(msg('kraken_spot', { kind: 'snapshot' }))).toBe('ok');
    expect(book.apply(msg('kraken_spot', { asks: [[102, 3]] }))).toBe('ok');
    expect(book.apply(msg('kraken_spot', { bids: [[105, 1]] }))).toBe('gap');
  });
});

describe('VENUES batch 2', () => {
  it('has Deribit after Bitget, and Kraken and Bitfinex after Coinbase, all USD at their own prices', () => {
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

describe('R23: gap-triggered reconnects are throttled', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('the first gap reconnects at once; repeated gaps are spaced 1, 2, 4 ... s', () => {
    const at: number[] = [];
    const gate = new GapReconnect(() => at.push(Date.now() - 1_000_000));
    // a gap arrives every half second; each reconnect fires as soon as the backoff allows
    for (let i = 0; i < 140; i++) { gate.request(); vi.advanceTimersByTime(500); }
    expect(at.slice(0, 7)).toEqual([0, 1000, 3000, 7000, 15_000, 31_000, 63_000]);
  });

  it('never fires more than 6 times in any 60 s, however often gaps arrive', () => {
    const at: number[] = [];
    const gate = new GapReconnect(() => at.push(Date.now()));
    for (let s = 0; s < 600; s++) { gate.request(); vi.advanceTimersByTime(1000); }
    expect(at.length).toBeGreaterThan(6);
    for (const t of at) expect(at.filter(u => u >= t && u < t + 60_000).length).toBeLessThanOrEqual(6);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(1000);
  });

  it('merges gaps that arrive while one is pending into a single reconnect', () => {
    const at: number[] = [];
    const gate = new GapReconnect(() => at.push(Date.now() - 1_000_000));
    gate.request();
    for (let i = 0; i < 20; i++) gate.request();
    vi.advanceTimersByTime(900);
    for (let i = 0; i < 20; i++) gate.request();
    vi.advanceTimersByTime(10_000);
    expect(at).toEqual([0, 1000]);
  });

  it('starts again at 1 s after a stable minute', () => {
    const at: number[] = [];
    const gate = new GapReconnect(() => at.push(Date.now() - 1_000_000));
    for (let i = 0; i < 4; i++) { gate.request(); vi.advanceTimersByTime(20_000); }
    const before = at.length;
    vi.advanceTimersByTime(120_000);
    gate.request();
    expect(at.length).toBe(before + 1);
    gate.request();
    vi.advanceTimersByTime(999);
    expect(at.length).toBe(before + 1);
    vi.advanceTimersByTime(1);
    expect(at.length).toBe(before + 2);
  });

  it('close cancels a pending reconnect', () => {
    let n = 0;
    const gate = new GapReconnect(() => n++);
    gate.request(); gate.request();
    gate.close();
    vi.advanceTimersByTime(10_000);
    expect(n).toBe(1);
  });
});
