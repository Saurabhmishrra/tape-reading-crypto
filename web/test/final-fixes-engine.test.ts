import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import { SweepDetector } from '../src/engine/sweeps';
import { detectHits } from '../src/app/hits';
import { loadRemote } from '../src/data/remote';
import type { BookMsg } from '../src/feeds/types';
import type { Trade, VenueId } from '../src/types';
import type { GradedLevel } from '../src/ui/map/renderer';
import type { WorkerOut } from '../src/worker/protocol';

const posted: unknown[] = [];
vi.stubGlobal('self', Object.assign(globalThis, { postMessage: (m: unknown) => { posted.push(m); } }));
const { Market } = await import('../src/worker/engine.worker');

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  deliver(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
}

const snap = (venue: VenueId, bid: number[], ask: number[], seq = 1000): BookMsg => ({
  kind: 'snapshot', coin: 'BTC', venue, t: Date.now(), source: 'rest', seq,
  bids: bid.map(p => [p, 1] as [number, number]), asks: ask.map(p => [p, 1] as [number, number]),
});

it('publishes recent candles before any book connects', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 7, 12));
  vi.stubGlobal('WebSocket', FakeSocket);
  posted.length = 0;
  const fetchMock = vi.fn(async (url: string) => {
    if (!url.includes('interval=1m&limit=300')) throw new Error('offline');
    return Response.json([[Date.now() - 60_000, 100, 102, 99, 101, 1, 0, 101]]);
  });
  vi.stubGlobal('fetch', fetchMock);
  const market = new Market('BTC');
  try {
    market.start();
    await vi.advanceTimersByTimeAsync(400);
    expect(posted).toContainEqual({ kind: 'candles', coin: 'BTC', venue: 'binance_perp',
      candles: [{ t: Date.UTC(2026, 11, 7, 11, 59), o: 100, h: 102, l: 99, c: 101, v: 101 }], short: [] });
    expect(posted).not.toContainEqual(expect.objectContaining({ kind: 'column' }));
  } finally {
    market.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.stubGlobal('self', globalThis);
  }
});

it('keeps the displayed candles during a reference switch until the new venue has recent history', async () => {
  vi.useFakeTimers();
  const now = Date.UTC(2026, 11, 7, 12);
  vi.setSystemTime(now);
  posted.length = 0;
  let resolveHistory!: (response: Response) => void;
  const okxHistory = new Promise<Response>(resolve => { resolveHistory = resolve; });
  const minutes = Array.from({ length: 5 }, (_, i) => now - (i + 1) * 60_000);
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/fapi/v1/klines') && url.includes('interval=1m')) {
      return Response.json(minutes.map(t => [t, 100, 102, 99, 101, 1, 0, 101]));
    }
    if (url.includes('okx.com') && url.includes('bar=1m')) return okxHistory;
    throw new Error('offline');
  });
  const market = new Market('BTC');
  const engine = market as unknown as {
    setReference(venue: VenueId, now: number): void; onTrade(event: Trade): void; flush(): void;
  };
  const current = () => (posted as WorkerOut[]).filter(m => m.kind === 'candles').at(-1);
  try {
    engine.setReference('binance_perp', now);
    await vi.advanceTimersByTimeAsync(1000);
    engine.flush();
    expect(current()).toMatchObject({ venue: 'binance_perp', candles: expect.arrayContaining([expect.objectContaining({ t: minutes[4] })]) });

    for (let i = 0; i < 3; i++) engine.setReference('okx_perp', Date.now());
    engine.onTrade({ coin: 'BTC', venue: 'okx_perp', t: Date.now(), px: 103, usd: 103, side: 'buy', id: 'okx' });
    engine.onTrade({ coin: 'BTC', venue: 'binance_perp', t: Date.now(), px: 102, usd: 102, side: 'buy', id: 'binance' });
    await vi.advanceTimersByTimeAsync(1000);
    engine.flush();
    expect(current()?.venue).toBe('binance_perp');
    expect(current()?.candles).toHaveLength(6);
    expect(current()?.candles.at(-1)?.c).toBe(102);

    resolveHistory(Response.json({ code: '0', data: minutes.map(t => [String(t), '103', '105', '102', '104', '1', '1', '104']) }));
    await vi.advanceTimersByTimeAsync(1000);
    engine.flush();
    expect(current()?.venue).toBe('okx_perp');
    expect(current()?.candles).toHaveLength(6);
  } finally {
    market.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.stubGlobal('self', globalThis);
  }
});

describe('A1 (R37): Binance re-snapshots when mid nears a frozen coverage edge', () => {
  it('nearSnapshotEdge: only Binance perp and spot, and only inside a quarter of the span', () => {
    const b = new VenueBook('binance_perp');
    b.apply(snap('binance_perp', [100_000, 99_800], [100_020, 100_200]));
    b.apply({ kind: 'delta', coin: 'BTC', venue: 'binance_perp', t: 1, firstSeq: 1000, seq: 1001, prevSeq: 999, bids: [], asks: [] });
    expect(b.ready).toBe(true);
    expect(b.nearSnapshotEdge()).toBe(false); // mid 100,010 of 99,800 .. 100,200
    b.apply({ kind: 'delta', coin: 'BTC', venue: 'binance_perp', t: 2, firstSeq: 1002, seq: 1002, prevSeq: 1001,
      bids: [[100_000, 0], [100_150, 1]], asks: [[100_020, 0], [100_170, 1]] });
    expect(b.nearSnapshotEdge()).toBe(true); // mid 100,160, 40 from the 100,200 edge, quarter span 100
    const other = new VenueBook('bybit_perp');
    other.apply({ ...snap('bybit_perp', [100_000, 99_800], [100_170, 100_200]), seq: 5 });
    expect(other.nearSnapshotEdge()).toBe(false);
  });

  describe('worker wiring', () => {
    let market: InstanceType<typeof Market>;
    let depthRequests = 0;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 11, 7, 12));
      FakeSocket.all = [];
      depthRequests = 0;
      vi.stubGlobal('WebSocket', FakeSocket);
      vi.stubGlobal('fetch', async (url: string) => {
        if (!String(url).includes('fapi.binance.com/fapi/v1/depth')) throw new Error('offline');
        depthRequests++;
        // The first snapshot is centred; every later one still has mid close to its ask edge.
        const rows = depthRequests === 1
          ? { bids: [['100000', '1'], ['99800', '1']], asks: [['100020', '1'], ['100200', '1']] }
          : { bids: [['100150', '1'], ['99950', '1']], asks: [['100170', '1'], ['100200', '1']] };
        return Response.json({ lastUpdateId: 1000 * depthRequests, T: Date.now(), ...rows });
      });
      market = new Market('BTC');
      market.start();
    });
    afterEach(() => { market.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.stubGlobal('self', globalThis); });

    it('one drift snapshot when mid walks to the ask edge, and the 30 s cooldown blocks the next', async () => {
      const socket = FakeSocket.all.find(s => s.url.includes('public/stream'))!;
      socket.open();
      await vi.advanceTimersByTimeAsync(100);
      expect(depthRequests).toBe(1);
      const delta = (U: number, u: number, pu: number, b: [string, string][], a: [string, string][]) =>
        ({ stream: 'btcusdt@depth@100ms', data: { e: 'depthUpdate', E: Date.now(), s: 'BTCUSDT', U, u, pu, b, a } });
      socket.deliver(delta(1000, 1001, 999, [], []));
      socket.deliver(delta(1002, 1002, 1001, [['100000', '0'], ['100150', '1']], [['100020', '0'], ['100170', '1']]));
      await vi.advanceTimersByTimeAsync(2500);
      expect(depthRequests).toBe(2);
      socket.deliver(delta(2000, 2001, 1999, [], [])); // bridges the drift snapshot (id 2000) and links the book
      await vi.advanceTimersByTimeAsync(20_000);
      expect(depthRequests).toBe(2); // cooldown
      await vi.advanceTimersByTimeAsync(10_000);
      expect(depthRequests).toBe(3);
    });
  });
});

describe('A2 (worker side): a ladder venue with no live book posts an empty ladder', () => {
  it('posts a ladder with no rows instead of going silent', () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const market = new Market('BTC');
    posted.length = 0;
    market.setLadderVenue('okx_perp');
    (market as unknown as { ladder(): void }).ladder();
    const msg = posted.find(m => (m as { kind: string }).kind === 'ladder') as { venue: string; bids: number[]; asks: number[] };
    expect(msg).toBeTruthy();
    expect(msg.venue).toBe('okx_perp');
    expect(msg.bids).toEqual([]);
    expect(msg.asks).toEqual([]);
    market.close();
    vi.unstubAllGlobals();
    vi.stubGlobal('self', globalThis);
  });
});

const tr = (venue: VenueId, t: number, usd: number, px: number, side: 'buy' | 'sell' = 'buy'): Trade =>
  ({ venue, coin: 'BTC', t, px, usd, side });

describe('A3 (R38): sweep hit ranges come from non-USD venues', () => {
  it('Coinbase walks $40 and Binance $5: the range is Binance\'s', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('coinbase_spot', 0, 200_000, 100_000));
    d.add(tr('coinbase_spot', 20, 100_000, 100_040));
    d.add(tr('binance_perp', 10, 200_000, 100_000));
    d.add(tr('binance_perp', 30, 100_000, 100_005));
    const [s] = d.flush(700);
    expect(s).toMatchObject({ pxFrom: 100_000, pxTo: 100_005 });
    expect(s!.usdOnly).toBeUndefined();
  });
  it('a USD-only sweep is flagged and makes no hit', () => {
    const d = new SweepDetector('BTC');
    d.add(tr('coinbase_spot', 0, 400_000, 100_000));
    d.add(tr('kraken_spot', 10, 200_000, 100_000));
    d.add(tr('kraken_spot', 20, 200_000, 100_050));
    const [s] = d.flush(700);
    expect(s).toMatchObject({ usdOnly: true, pxFrom: 100_000, pxTo: 100_050 });
    const level = { id: 'L', coin: 'BTC', type: 'stop_cluster', side: 'support', price: 100_020, lo: 100_020, hi: 100_020,
      grade: { state: 'holds', d: 0.1, n: 30, source: 'ref' } } as unknown as GradedLevel;
    expect(detectHits([s!], [level], 'BTC', [])).toEqual([]);
    const mixed = d.flush(1000);
    expect(mixed).toEqual([]);
    expect(detectHits([{ ...s!, usdOnly: undefined }], [level], 'BTC', [])).toHaveLength(1);
  });
});

describe('A4: a reference switch drops the previous venue\'s pace baseline', () => {
  it('usualPerMin is null right after the switch', () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const market = new Market('BTC');
    const m = market as unknown as { pace: { setUsual(c: unknown[]): void; usualPerMin(n: number): number | null };
      setReference(v: VenueId | null, n: number): void };
    const now = Date.now(), hour = 3_600_000;
    const week = 7 * 24 * hour;
    const candles = [1, 2, 3].map(k => ({ t: Math.floor(now / hour) * hour - k * week, o: 1, h: 1, l: 1, c: 1, v: 6_000_000 }));
    m.pace.setUsual(candles);
    expect(m.pace.usualPerMin(now)).not.toBeNull();
    m.setReference('binance_perp', now);
    expect(m.pace.usualPerMin(now)).toBeNull();
    market.close();
    vi.unstubAllGlobals();
    vi.stubGlobal('self', globalThis);
  });
});

describe('A7: a malformed scorecard row cannot reach gradeLevels', () => {
  it('drops null and non-object rows in loadRemote', async () => {
    const fx = (name: string) => JSON.parse(
      readFileSync(new URL(`../../contract/fixtures/${name}.json`, import.meta.url), 'utf-8'));
    const read = (async () => {
      const meta = fx('meta'), levels = { ...fx('levels_latest'), generated_ms: meta.run_ended_ms };
      const scorecard = fx('scorecard');
      scorecard.generated_ms = meta.run_started_ms;
      scorecard.rows = [null, 5, 'x', ...scorecard.rows];
      return Response.json({ version: 1, run_ms: meta.run_started_ms, levels, scorecard, meta });
    }) as typeof fetch;
    const clean = fx('scorecard').rows.length;
    const result = await loadRemote(read, fx('meta').run_ended_ms, undefined, '/fixtures');
    expect(result.scorecard!.rows).toHaveLength(clean);
    expect(result.scorecard!.rows.every(r => r && typeof r === 'object')).toBe(true);
  });
});

it('keeps 5 s candles for every venue: a handover sends the new venue its full short history, and no stale bars', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 7, 12));
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  posted.length = 0;
  const market = new Market('BTC') as any;
  try {
    const trade = (venue: VenueId, t: number, px: number) =>
      ({ venue, coin: 'BTC', t, px, usd: 100, side: 'buy' }) as Trade;
    market.reference = 'okx_perp';
    market.hadReference = true;
    market.displayedCandleVenue = 'okx_perp';
    // 60 s of ticks, one a second, on both venues, with the clock following.
    for (let i = 0; i < 60; i++) {
      const now = Date.now();
      market.onTrade(trade('okx_perp', now, 100 + i));
      market.onTrade(trade('bitget_perp', now, 200 + i));
      await vi.advanceTimersByTimeAsync(1000);
    }
    market.builder('bitget_perp').seed([{ t: Date.now() - 120_000, o: 200, h: 201, l: 199, c: 200, v: 1 }]); // its 1m klines
    // Hand over: bitget becomes the displayed venue.
    market.reference = 'bitget_perp';
    market.displayedCandleVenue = 'bitget_perp';
    market.candleDirty = true;
    posted.length = 0;
    market.flush();
    const msg = posted.find((m: any) => m.kind === 'candles') as any;
    expect(msg.venue).toBe('bitget_perp');
    expect(msg.short.length).toBeGreaterThanOrEqual(12);
    expect(msg.short[0].o).toBe(200);
    // A venue that went quiet sends nothing older than 15 minutes.
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    market.candleDirty = true;
    posted.length = 0;
    market.flush();
    const later = posted.find((m: any) => m.kind === 'candles') as any;
    expect(later.short).toEqual([]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.stubGlobal('self', globalThis);
  }
});
