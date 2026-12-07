import { describe, expect, it } from 'vitest';
import { aggregate } from '../src/book/grid';
import { WallRegistry } from '../src/walls/wallRegistry';
import { VenueBook } from '../src/book/venueBook';
import { SnapshotBackoff, SteadyPoll } from '../src/engine/backoff';
import { pickReference } from '../src/engine/reference';
import { validateLevels, offlineLabel } from '../src/data/remote';
import { subscribe, subscribeRounded, nSigFigsFor } from '../src/feeds/hyperliquid';
import { fetchVenueKlines } from '../src/engine/candles';
import { CandleThrottle } from '../src/engine/reference';
import { VENUES } from '../src/config';
import type { BookMsg } from '../src/feeds/types';
import type { Level, VenueId } from '../src/types';

const coin = 'BTC' as const;
const venue = 'binance_perp' as const;
// Real-shaped Binance perp snapshot: 1000 levels spanning about 32 bps either side of 59,520.
const bids = Array.from({ length: 1000 }, (_, i): [number, number] => [59_520 - i * 0.19, 0.5]);
const asks = Array.from({ length: 1000 }, (_, i): [number, number] => [59_520.1 + i * 0.19, 0.5]);
const snapshot = (over: Partial<BookMsg> = {}): BookMsg => ({ kind: 'snapshot', coin, venue, t: 10, seq: 100, bids, asks, ...over });
const delta = (over: Partial<BookMsg>): BookMsg => ({ kind: 'delta', coin, venue, t: 11, firstSeq: 100, seq: 101, prevSeq: 100,
  bids: [], asks: [], ...over });
const edgeBps = (book: VenueBook) => {
  const mid = book.mid()!;
  return { bid: (mid - bids.at(-1)![0]) / mid * 1e4, ask: (asks.at(-1)![0] - mid) / mid * 1e4 };
};

describe('book reach', () => {
  it('equals the snapshot edge after a snapshot and a bridging delta', () => {
    const book = new VenueBook(venue);
    book.apply(snapshot());
    book.apply(delta({ firstSeq: 90, seq: 101, prevSeq: 99, bids: [[59_520, 0.7]] }));
    expect(book.ready).toBe(true);
    const reach = book.reach();
    expect(reach.bid).toBeCloseTo(edgeBps(book).bid, 6);
    expect(reach.ask).toBeCloseTo(edgeBps(book).ask, 6);
    expect(reach.bid).toBeGreaterThan(25);
    expect(reach.bid).toBeLessThan(40);
  });

  it('is not widened by a delta at $1,000 or $460,100', () => {
    const book = new VenueBook(venue);
    book.apply(snapshot());
    book.apply(delta({ firstSeq: 90, seq: 101, prevSeq: 99 }));
    const before = book.reach();
    expect(book.apply(delta({ seq: 102, firstSeq: 102, prevSeq: 101, bids: [[1000, 12.4]], asks: [[460_100, 3]] }))).toBe('ok');
    expect(book.levels('bid').at(-1)![0]).toBe(1000);
    expect(book.reach()).toEqual(before);
  });

  it('resets coverage on a new snapshot', () => {
    const book = new VenueBook(venue);
    book.apply(snapshot());
    book.apply(delta({ firstSeq: 90, seq: 101, prevSeq: 99, bids: [[1000, 1]], asks: [[460_100, 1]] }));
    const narrow = snapshot({ seq: 200, bids: bids.slice(0, 100), asks: asks.slice(0, 100) });
    book.apply(narrow);
    book.apply(delta({ firstSeq: 150, seq: 201, prevSeq: 199 }));
    expect(book.reach().bid).toBeCloseTo((59_520 - bids[99]![0]) / 59_520 * 1e4, 1);
    expect(book.reach().bid).toBeLessThan(5);
    expect(book.levels('bid').some(([p]) => p === 1000)).toBe(false);
  });

  it('keeps coverage through snapshot and restore', () => {
    const book = new VenueBook(venue);
    book.apply(snapshot());
    book.apply(delta({ firstSeq: 90, seq: 101, prevSeq: 99, bids: [[1000, 1]] }));
    const copy = new VenueBook(venue);
    copy.restore(book.snapshot());
    expect(copy.reach()).toEqual(book.reach());
  });
});

describe('far diff levels reach every consumer', () => {
  const synced = () => {
    const book = new VenueBook(venue);
    book.apply(snapshot());
    book.apply(delta({ firstSeq: 90, seq: 101, prevSeq: 99 }));
    return book;
  };
  const farDiff = delta({ seq: 102, firstSeq: 102, prevSeq: 101, bids: [[1000, 12.4], [59_000, 1000]], asks: [[460_100, 3]] });

  it('keeps the grid reach at the snapshot edge', () => {
    const book = synced();
    book.apply(farDiff);
    const col = aggregate([book], coin, 59_520, 0);
    expect(col.reach![0]).toBeCloseTo(bids.at(-1)![0], 6);
    expect(col.reach![1]).toBeCloseTo(asks.at(-1)![0], 6);
  });

  it('keeps the wall edge at the snapshot edge, so a wall beyond coverage is not eligible', () => {
    const book = synced();
    book.apply(farDiff);
    const reg = new WallRegistry(coin);
    reg.sample(venue, book, 0);
    expect(reg.walls()).toEqual([]);
    // The same size inside coverage does qualify.
    book.apply(delta({ seq: 103, firstSeq: 103, prevSeq: 102, bids: [[59_400, 1000]] }));
    reg.sample(venue, book, 5000);
    expect(reg.walls()).toHaveLength(1);
    expect(reg.walls()[0]!.lo).toBeGreaterThan(59_300);
  });

  it('keeps coverage at the snapshot edge when a delta deletes the edge level (intended: what the snapshot showed)', () => {
    const book = synced();
    const edge = bids.at(-1)![0];
    expect(book.coverage().bid).toBe(edge);
    book.apply(delta({ seq: 102, firstSeq: 102, prevSeq: 101, bids: [[edge, 0]] }));
    expect(book.levels('bid').at(-1)![0]).toBeGreaterThan(edge);
    expect(book.coverage().bid).toBe(edge);
  });
});

describe('steady polls', () => {
  it('keeps the base interval through 10 successful polls, doubles on a failure, and recovers on success', () => {
    const poll = new SteadyPoll(20_000);
    let now = 0;
    for (let i = 0; i < 10; i++) {
      expect(poll.due(now)).toBe(true);
      poll.ok(now);
      expect(poll.wait(now)).toBe(20_000);
      now += 20_000;
    }
    poll.fail(now);
    expect(poll.wait(now)).toBe(1000);
    expect(poll.due(now + 1000)).toBe(true);
    poll.fail(now + 1000);
    expect(poll.wait(now + 1000)).toBe(2000);
    now += 3000;
    poll.ok(now);
    expect(poll.wait(now)).toBe(20_000);
    expect(poll.due(now + 20_000)).toBe(true);
  });

  it('backs off a failing OKX-style 60 s supplement poll instead of retrying at once', () => {
    const poll = new SteadyPoll(60_000);
    poll.ok(0);
    expect(poll.due(59_999)).toBe(false);
    expect(poll.due(60_000)).toBe(true);
    const waits: number[] = [];
    let now = 60_000;
    for (let i = 0; i < 5; i++) { poll.fail(now); waits.push(poll.wait(now)); now += poll.wait(now); }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000]);
  });

  it('never exceeds 6 requests per minute even when polls succeed fast', () => {
    const poll = new SteadyPoll(1000);
    const starts: number[] = [];
    for (let now = 0; now < 300_000; now += 100) if (poll.due(now)) { starts.push(now); poll.ok(now); }
    for (const t of starts) expect(starts.filter(x => x >= t && x < t + 60_000).length).toBeLessThanOrEqual(6);
  });
});

describe('snapshot backoff', () => {
  it('waits 1, 2, 4, 8, 16, 32, 60, 60 s after consecutive failures', () => {
    const b = new SnapshotBackoff();
    expect(b.next(0)).toBe(0);
    let now = 0;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      b.fail(now);
      const wait = b.next(now);
      waits.push(wait / 1000);
      now += wait;
      expect(b.next(now)).toBe(0);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  });

  it('resets after 60 s of a stable link', () => {
    const b = new SnapshotBackoff();
    for (let i = 0, t = 0; i < 4; i++) { b.fail(t); t += b.next(t); }
    b.ok(20_000);
    b.fail(90_000);
    expect(b.next(90_000)).toBe(1000);
  });

  it('never allows more than 6 requests in any 60 s', () => {
    const b = new SnapshotBackoff();
    const starts: number[] = [];
    // A snapshot that succeeds but keeps failing to bridge looks like ok, then a gap.
    for (let now = 0; now < 600_000; now += 100) {
      if (b.next(now) > 0) continue;
      starts.push(now);
      b.ok(now);
    }
    for (const s of starts) expect(starts.filter(t => t >= s && t < s + 60_000).length).toBeLessThanOrEqual(6);
    expect(starts.length).toBeGreaterThan(8);
  });
});

describe('reference venue', () => {
  it('picks binance_perp, okx_perp, bybit_perp, bitget_perp in order, else null', () => {
    const live = (...v: VenueId[]) => new Set<VenueId>(v);
    expect(pickReference(live('bybit_perp', 'okx_perp', 'binance_perp'))).toBe('binance_perp');
    expect(pickReference(live('bybit_perp', 'okx_perp', 'coinbase_spot'))).toBe('okx_perp');
    expect(pickReference(live('bitget_perp', 'bybit_perp'))).toBe('bybit_perp');
    expect(pickReference(live('bitget_perp'))).toBe('bitget_perp');
    expect(pickReference(live('coinbase_spot', 'hyperliquid_perp'))).toBeNull();
    expect(pickReference(live())).toBeNull();
  });

  it('posts candles at most once a second', () => {
    const t = new CandleThrottle();
    expect(t.due(1000)).toBe(true);
    expect(t.due(1200)).toBe(false);
    expect(t.due(1999)).toBe(false);
    expect(t.due(2000)).toBe(true);
  });
});

describe('remote validation', () => {
  const good: Level = { id: 'a', coin, type: 'round', scope: null, side: 'support', price: 100, lo: 99, hi: 101,
    far: null, usd: null, name: null, source: 'hyperliquid' };
  it('drops NaN prices, inverted ranges and unknown types, and keeps good levels', () => {
    const rows = [good, { ...good, id: 'nan', price: NaN }, { ...good, id: 'inv', lo: 102, hi: 101 },
      { ...good, id: 'type', type: 'mystery' }, { ...good, id: 'out', price: 150 },
      { ...good, id: 'pivot', type: 'pivot', price: 100, lo: 100, hi: 100 }, null, 7];
    expect(validateLevels(rows).map(l => l.id)).toEqual(['a', 'pivot']);
    expect(validateLevels('nope')).toEqual([]);
  });

  it('keeps showing the age of retained data while offline', () => {
    const now = 10 * 60_000;
    expect(offlineLabel(now - 12 * 60_000, now)).toBe('Grader offline, data 12 min old');
    expect(offlineLabel(null, now)).toBe('Grader offline');
  });
});

describe('Hyperliquid depth', () => {
  it('uses separate full-precision and rounded subscriptions', () => {
    const sent: string[] = [];
    const ws = { send: (raw: string) => sent.push(raw) } as unknown as WebSocket;
    subscribe(ws, 'BTC');
    const native = sent.map(raw => JSON.parse(raw).subscription);
    expect(native.find(x => x.type === 'l2Book')).toEqual({ type: 'l2Book', coin: 'BTC' });
    expect(native.map(x => x.type)).toEqual(['trades', 'l2Book', 'activeAssetCtx']);
    sent.length = 0;
    subscribeRounded(ws, 'BTC');
    subscribeRounded(ws, 'ETH');
    expect(sent.map(raw => JSON.parse(raw).subscription)).toEqual(['BTC', 'ETH'].map(coin =>
      ({ type: 'l2Book', coin, nSigFigs: nSigFigsFor(coin as 'BTC' | 'ETH') })));
  });
});

describe('venue config', () => {
  it('gives every live venue a kind and a quote', () => {
    const quote = Object.fromEntries(VENUES.map(v => [v.id, `${v.kind}/${v.quote}`]));
    expect(quote).toEqual({ binance_perp: 'perp/USDT', binance_spot: 'spot/USDT', bybit_perp: 'perp/USDT',
      bybit_spot: 'spot/USDT', okx_perp: 'perp/USDT', okx_spot: 'spot/USDT', bitget_perp: 'perp/USDT',
      coinbase_spot: 'spot/USD', hyperliquid_perp: 'perp/USDC', deribit_perp: 'perp/USD', kraken_spot: 'spot/USD',
      bitfinex_spot: 'spot/USD' });
  });
});

describe('venue klines', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body));
  it('reads OKX history in pages and returns quote volume', async () => {
    const urls: string[] = [];
    const row = (ts: number) => [String(ts), '100', '102', '99', '101', '5', '5', '505', '1'];
    const fetchFn = (async (url: string) => {
      urls.push(String(url));
      const after = new URL(String(url)).searchParams.get('after');
      const top = after ? Number(after) - 3_600_000 : 1_000 * 3_600_000;
      const n = after ? 20 : 100;
      return json({ code: '0', data: Array.from({ length: n }, (_, i) => row(top - i * 3_600_000)) });
    }) as unknown as typeof fetch;
    const candles = await fetchVenueKlines('okx_perp', coin, '1h', 120, fetchFn);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('/api/v5/market/history-candles');
    expect(urls[0]).toContain('instId=BTC-USDT-SWAP');
    expect(urls[1]).toContain('after=');
    expect(candles).toHaveLength(120);
    expect(candles[0]!.t).toBeLessThan(candles.at(-1)!.t);
    expect(candles[0]).toMatchObject({ o: 100, h: 102, l: 99, c: 101, v: 505 });
  });

  it('reads Bybit linear klines with turnover as volume', async () => {
    const fetchFn = (async (url: string) => {
      expect(String(url)).toContain('category=linear');
      expect(String(url)).toContain('limit=3');
      return json({ retCode: 0, result: { list: [['3600000', '10', '12', '9', '11', '2', '22'],
        ['0', '8', '10', '7', '10', '3', '30']] } });
    }) as unknown as typeof fetch;
    const candles = await fetchVenueKlines('bybit_perp', coin, '1h', 3, fetchFn);
    expect(candles.map(c => c.t)).toEqual([0, 3_600_000]);
    expect(candles[1]).toMatchObject({ o: 10, c: 11, v: 22 });
  });

  it('reads Binance klines with quote volume and has a clear gap for venues without a fetcher', async () => {
    const fetchFn = (async () => json([[0, '1', '2', '0.5', '1.5', '10', 1, '15.5']])) as unknown as typeof fetch;
    expect((await fetchVenueKlines('binance_perp', coin, '1m', 1, fetchFn))[0]!.v).toBe(15.5);
    await expect(fetchVenueKlines('deribit_perp', coin, '1m', 1, fetchFn)).rejects.toThrow(/not wired/);
  });
});
