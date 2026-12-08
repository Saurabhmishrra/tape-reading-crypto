import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import type { BookMsg, Order } from '../src/feeds/types';
import { holm, signP } from '../src/grade/confirmation';
import { bookClock, bookIsLive, TradeGate } from '../src/engine/freshness';
import { CaptureReplay } from '../src/research/replay';
import { MarketRecorder, captureSessions, payloadBytes, readCapture } from '../src/research/storage';
import * as studyModule from '../src/research/study';
import { evaluateReplenishment, ReplenishmentStudy, type StudySample } from '../src/research/study';
import type { Absorb } from '../src/research/types';
import type { Trade } from '../src/types';
import { retentionCopy } from '../src/ui/research';

// The worker module reads `self` on import; Market is exported so it can be driven without sockets.
vi.stubGlobal('self', globalThis);
const { Market } = await import('../src/worker/engine.worker');

// The stored capture must remain within the recorder's rolling retention window.
const now = Date.now() - 10_000;
const trade: Trade = { t: now, id: '10', coin: 'BTC', venue: 'binance_spot', px: 100, side: 'sell', usd: 100 };
const book: BookMsg = { kind: 'snapshot', coin: 'BTC', venue: 'okx_perp', t: now, seq: 1,
  bids: [[100, 3]], asks: [[101, 4]] };

describe('research feed integrity', () => {
  it('keeps exchange age distinct from receipt age and filters stale events, duplicate IDs and trade gaps', () => {
    expect(bookClock({ ...book, t: now - 120_000 }, now)).toBeNull();
    expect(bookIsLive(bookClock({ ...book, t: now - 14_000 }, now)!, now + 2000)).toBe(false);
    expect(bookClock({ ...book, timestamp: 'receipt' }, now)).toEqual({ received: now, exchange: null });
    const gate = new TradeGate();
    expect(gate.inspect(trade, now)).toEqual({});
    expect(gate.inspect(trade, now)).toEqual({ drop: 'duplicate' });
    expect(gate.inspect({ ...trade, id: '13' }, now)).toEqual({ jump: [11, 12] });
    expect(gate.inspect({ ...trade, id: '14', t: now - 22_000 }, now)).toEqual({ drop: 'late' });
    expect(gate.inspect({ ...trade, id: undefined }, now)).toEqual({});
    expect(gate.inspect({ ...trade, id: undefined }, now)).toEqual({});
  });

  it('records a burst independently and replays depth, tail expiry, and disconnects in receipt order', async () => {
    const recorder = new MarketRecorder('ETH');
    recorder.setRecording(true);
    const original = new VenueBook('okx_perp');
    original.apply(book);
    const supplement = { ...book, bids: [[90, 6]] as Order[], asks: [[111, 7]] as Order[] };
    original.extend(supplement);
    const clock = { received: now, exchange: now };
    recorder.checkpoint(now, () => [{ state: original.snapshot(), clock }]);
    for (let i = 0; i < 5000; i++) recorder.record({ at: now + i + 1, kind: 'trade', trade: { ...trade, id: String(i) } });
    recorder.record({ at: now + 6000, kind: 'supplement', book: null });
    recorder.record({ at: now + 7000, kind: 'boundary', channel: 'book', reason: 'reconnect', venue: 'okx_perp' });
    await recorder.close();
    const [session] = await captureSessions('ETH');
    const { events } = await readCapture(session!.session, now, now + 8000);
    expect(events.filter(event => event.kind === 'trade')).toHaveLength(5000);
    expect(recorder.health.events).toBe(5003);
    expect(recorder.health.retainedMs).toBe(7000); // newest (now + 7000) minus oldest (the checkpoint at now)
    const replay = new CaptureReplay(events);
    replay.seek(now + 4000);
    expect(replay.view('okx_perp', now + 4000).book.levels('bid')).toEqual([[100, 3], [90, 6]]);
    replay.seek(now + 6000);
    expect(replay.view('okx_perp', now + 6000).book.levels('bid')).toEqual([[100, 3]]);
    replay.seek(now + 7500);
    expect(replay.view('okx_perp', now + 7500)).toMatchObject({ live: false, continuity: 'book reconnect' });
    replay.seek(now + 4000);
    expect(replay.view('okx_perp', now + 4000).book.levels('bid')).toEqual([[100, 3], [90, 6]]);
  });
});

describe('replenishment research', () => {
  it('reports mid markout at 1, 5 and 30 s, signed against the aggressor, with no execution model', () => {
    expect('EXECUTION' in studyModule).toBe(false);
    const run = (side: Trade['side'], px: number) => {
      const done: StudySample[] = [];
      const study = new ReplenishmentStudy(sample => done.push(sample));
      const quote = (dt: number, bid: number, ask: number) =>
        study.book(trade.venue, now + dt, now + dt, [[[bid, 11]], [[ask, 10]]]);
      quote(0, 100, 101); // mid 100.5 when the aggressor hits
      study.trade({ ...trade, id: side, side, px, t: now + 1 }, now + 1);
      quote(1001, 101, 102); // mid 101.5
      quote(5001, 99, 100); // mid 99.5
      quote(30_001, 100, 101); // mid 100.5
      return done;
    };
    const raw = [(101.5 - 100.5) / 100.5, (99.5 - 100.5) / 100.5, 0].map(x => x * 1e4);
    const [sold] = run('sell', 100); // a bid was hit: price up means against the aggressor, so positive
    const [bought] = run('buy', 101); // an ask was lifted: price up means with the aggressor, so negative
    sold!.markout.forEach((v, i) => expect(v).toBeCloseTo(raw[i]!, 9));
    bought!.markout.forEach((v, i) => expect(v).toBeCloseTo(-raw[i]!, 9));
    // Bid size exceeds ask size, so the imbalance baseline leans up, so it carries the raw sign on both sides.
    bought!.baseline.forEach((v, i) => expect(v).toBeCloseTo(raw[i]!, 9));
    expect(sold!.end).toBe(now + 30_001);
  });

  it('emits a running absorb count from the second refill of a cohort', () => {
    const absorbs: Absorb[] = [];
    const study = new ReplenishmentStudy(() => {}, items => absorbs.push(...items));
    const quote = (dt: number, top: number) => study.book(trade.venue, now + dt, now + dt, [[[100, top], [99, 20]], [[101, 20]]]);
    const hit = (dt: number) => study.trade({ ...trade, id: String(dt), t: now + dt }, now + dt);
    quote(0, 10); quote(5500, 10);
    hit(6000); quote(6010, 13);
    expect(absorbs).toHaveLength(0);
    hit(6020); quote(6030, 17);
    expect(absorbs).toEqual([{ t: now + 6000, venue: trade.venue, side: 'bid', px: 100, refills: 2, takerUsd: 200 }]);
    hit(6040); quote(6050, 21);
    expect(absorbs).toHaveLength(2);
    expect(absorbs.map(a => a.refills)).toEqual([2, 3]);
    expect(new Set(absorbs.map(a => a.t))).toEqual(new Set([now + 6000]));
    expect(absorbs[1]!.takerUsd).toBeGreaterThanOrEqual(absorbs[0]!.takerUsd);
  });

  it('chooses retention copy for the four recording states', () => {
    expect(retentionCopy(false, 0)).toBe('Nothing is recorded until you press Record.');
    expect(retentionCopy(true, 59_999)).toBe('Recording. Less than a minute kept so far.');
    expect(retentionCopy(true, 60_000)).toBe('Recording keeps the last 1 minute on this device.');
    expect(retentionCopy(true, 37 * 60_000 + 5)).toBe('Recording keeps the last 37 minutes on this device.');
  });

  it('requires separated chronological evidence and adjusts the full set of hypotheses', () => {
    const sample = (at: number, replenished: boolean): StudySample => ({
      venue: 'okx_perp', at, exchange: at, end: at + 30_500, side: 'sell', replenished,
      refillCount: replenished ? 2 : 0, refillUsd: replenished ? 1200 : 0, flowUsd: -1000,
      ofiUsd: 1000, distanceBps: -.5, spreadBps: 1, volatilityBps: 2, depthUsd: 100_000, printUsd: 2000,
      imbalance: 0, markout: replenished ? [3, 4, 5] : [-1, -1, -1], baseline: [0, 0, 0],
    });
    const samples = Array.from({ length: 36 }, (_, i) => i * 21_600_000).flatMap(start =>
      [1000, 301_000, 601_000].flatMap(offset => [sample(start + offset, false), sample(start + offset + 40_000, true)]));
    expect(evaluateReplenishment(samples).results.map(r => r.status)).toEqual(Array(3).fill('Confirmed in held-out blocks'));
    expect(evaluateReplenishment(samples.slice(0, 24)).results[0]!.status).toBe('Collecting');
    expect(holm([.03, .02, .01])).toEqual(new Set([2, 1, 0]));
    expect(holm([.03, .02, .019]).size).toBe(0);
    expect(signP(Array(10).fill(5), 1)).toBeCloseTo(1 / 1024);
  });
});

describe('recording on request', () => {
  const sessionsFor = async () => (await captureSessions('BTC'));
  const feedTrade = (id: string) => ({ kind: 'trade' as const, coin: 'BTC' as const, venue: 'binance_spot' as const,
    t: Date.now(), px: 100, usd: 100, side: 'buy' as const, id });
  const internals = (m: InstanceType<typeof Market>) => m as unknown as {
    events(items: unknown[]): boolean;
    recorder: MarketRecorder;
  };

  it('makes no IndexedDB writes until record is on, and none after it goes off', async () => {
    const market = new Market('BTC');
    const m = internals(market);
    expect(m.recorder.health.recording).toBe(false);
    m.events([feedTrade('1')]);
    m.recorder.flush();
    await m.recorder.close();
    expect(await sessionsFor()).toEqual([]);

    market.setRecording(true);
    m.events([feedTrade('2')]);
    market.setRecording(false);
    m.events([feedTrade('3')]);
    m.recorder.flush();
    await m.recorder.close();
    const [session] = await sessionsFor();
    const { events } = await readCapture(session!.session, 0, Date.now() + 5000);
    expect(events.filter(e => e.kind === 'trade').map(e => (e as { trade: Trade }).trade.id)).toEqual(['2']);
    expect(m.recorder.health.recording).toBe(false);
  });

  it('reports what is already stored before any new flush', async () => {
    const fresh = new MarketRecorder('ETH'); // the first test stored ETH events spanning 7000 ms
    expect(fresh.health.retainedMs).toBe(0);
    await fresh.loaded;
    expect(fresh.health.retainedMs).toBe(7000);
    expect(fresh.health.recording).toBe(false);
    expect(retentionCopy(fresh.health.recording, fresh.health.retainedMs))
      .toBe('Recording is stopped. This device holds less than a minute.');
  });

  it('counts UTF-8 bytes, not characters times two', () => {
    expect(payloadBytes('é')).toBe(2);
    expect(payloadBytes('abc')).toBe(3);
    expect(payloadBytes('€')).toBe(3);
  });

  it('takes full-book checkpoints every 60 seconds', () => {
    const recorder = new MarketRecorder('ETH');
    recorder.setRecording(true);
    const books = vi.fn(() => []);
    recorder.checkpoint(now, books);
    recorder.checkpoint(now + 20_000, books);
    recorder.checkpoint(now + 59_999, books);
    expect(books).toHaveBeenCalledTimes(1);
    recorder.checkpoint(now + 60_000, books);
    expect(books).toHaveBeenCalledTimes(2);
  });

  it('keeps the database under the trc-capture-v1 name', async () => {
    const names = (await indexedDB.databases()).map(d => d.name);
    expect(names).toContain('trc-capture-v1');
    expect(names).not.toContain('tape-reader-capture-v1');
  });

  it('stops recording after ten minutes hidden and does not resume on its own', () => {
    let t = 1_000_000;
    const market = new Market('BTC', () => t);
    const minutes = (n: number) => n * 60_000;
    market.setRecording(true);
    market.visibility(true);
    t += minutes(9);
    market.sweep();
    expect(market.recording).toBe(true);
    t += minutes(1);
    market.sweep();
    expect(market.recording).toBe(false);
    market.visibility(false);
    market.sweep();
    expect(market.recording).toBe(false);

    market.setRecording(true);
    market.visibility(true);
    t += minutes(5);
    market.visibility(false); // coming back resets the hidden timer
    t += minutes(1);
    market.visibility(true);
    t += minutes(9);
    market.sweep();
    expect(market.recording).toBe(true);
    t += minutes(1);
    market.sweep();
    expect(market.recording).toBe(false);
  });
});

describe('capture overflow', () => {
  it('stops recording for good when the queue fills, and writes nothing more', () => {
    const recorder = new MarketRecorder('BTC');
    recorder.setRecording(true);
    for (let i = 0; i < 33_000; i++) recorder.record({ at: now + i, kind: 'trade', trade: { ...trade, id: String(i) } });
    expect(recorder.health.state).toBe('overflow');
    expect(recorder.health.recording).toBe(false);
    const events = recorder.health.events;
    recorder.record({ at: now + 99_999, kind: 'trade', trade: { ...trade, id: 'late' } });
    recorder.setRecording(true);
    expect(recorder.health.recording).toBe(false);
    expect(recorder.health.events).toBe(events);
  });
});

it('seeks the prior checkpoint across the full interval and counts only recorded time after restarting', async () => {
  const recorder = new MarketRecorder('ETH');
  await recorder.loaded;
  const previousSpan = recorder.health.retainedMs;
  const start = now + 12 * 3_600_000, resume = start + 6 * 3_600_000;
  recorder.setRecording(true);
  recorder.checkpoint(start, () => []);
  recorder.flush();
  for (let dt = 5000; dt <= 55_000; dt += 5000) {
    recorder.record({ at: start + dt, kind: 'trade', trade: { ...trade, coin: 'ETH', id: String(dt) } });
    recorder.flush();
  }
  recorder.setRecording(false);
  recorder.setRecording(true); // Restart while previous writes are still queued.
  recorder.checkpoint(resume, () => []);
  recorder.record({ at: resume + 6000, kind: 'trade', trade: { ...trade, coin: 'ETH', id: 'resume' } });
  await recorder.close();

  const sessions = await captureSessions('ETH');
  const original = sessions.find(s => s.start === start)!;
  const later = sessions.find(s => s.start === resume)!;
  expect(original?.session).not.toBe(later?.session);
  expect(recorder.health.retainedMs - previousSpan).toBe(61_000);
  const { events } = await readCapture(original.session, start + 40_000, start + 55_000);
  expect(events[0]).toMatchObject({ kind: 'checkpoint', at: start });
  expect(events.at(-1)?.at).toBe(start + 55_000);
});

it('replays native and rounded Hyperliquid depth independently', () => {
  const at = now + 100,
    book = (precision: 'native' | 'rounded', px: number): BookMsg => ({
      kind: 'snapshot', venue: 'hyperliquid_perp', coin: 'BTC', t: at, precision, bids: [[px, 2]], asks: [[px + 100, 1]]
    }),
    clock = { exchange: at, received: at };
  const replay = new CaptureReplay([
    { at, kind: 'book', book: book('native', 46_079), clock },
    { at, kind: 'book', book: book('rounded', 46_000), clock },
    { at: at + 1, kind: 'boundary', channel: 'book', venue: 'hyperliquid_perp', reason: 'reconnect', precision: 'rounded' },
  ]);
  replay.seek(at);
  expect(replay.view('hyperliquid_perp', at).book.bestBid()).toBe(46_079);
  expect(replay.view('hyperliquid_perp', at, 'rounded').book.bestBid()).toBe(46_000);
  replay.seek(at + 1);
  expect(replay.view('hyperliquid_perp', at + 1, 'rounded').live).toBe(false);
  expect(replay.view('hyperliquid_perp', at + 1).live).toBe(true);
});
