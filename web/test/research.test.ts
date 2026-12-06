import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import type { BookMsg, Order } from '../src/feeds/types';
import { holm, signP } from '../src/grade/confirmation';
import { bookClock, bookIsLive, TradeGate } from '../src/research/freshness';
import { CaptureReplay } from '../src/research/replay';
import { MarketRecorder, captureSessions, readCapture } from '../src/research/storage';
import { evaluateReplenishment, ReplenishmentStudy, type StudySample } from '../src/research/study';
import type { Trade } from '../src/types';

const now = Date.UTC(2026, 11, 6, 12);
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
  it('uses two observed refills and prices the delayed entry and exits through visible depth and costs', () => {
    const complete: StudySample[] = [];
    const study = new ReplenishmentStudy(sample => complete.push(sample));
    const venue = trade.venue;
    const quote = (dt: number, top: number) => study.book(venue, now + dt, now + dt, [[[100, top], [99, 20]], [[101, 20]]]);
    const hit = (dt: number) => study.trade({ ...trade, id: String(dt), t: now + dt }, now + dt);
    quote(0, 10); hit(1); quote(251, 10); // Initial control enters.
    quote(1251, 10); quote(5251, 10);
    hit(6000); quote(6010, 13);
    hit(6020); quote(6030, 17);
    hit(6040); quote(6300, 17);
    quote(7300, 17); quote(11300, 17); quote(30251, 17); quote(36300, 17);
    const replenished = complete.find(sample => sample.replenished);
    expect(replenished).toMatchObject({ replenished: true, refillCount: 2, refillUsd: 700, end: now + 36300 });
    expect(replenished!.net[0]).toBeCloseTo(10_000 * (100 / 101 - 1) - 12);
    expect(replenished!.mid).toEqual([0, 0, 0]);
  });

  it('requires separated chronological evidence and adjusts the full set of hypotheses', () => {
    const sample = (at: number, replenished: boolean): StudySample => ({
      venue: 'okx_perp', at, exchange: at, end: at + 30_500, side: 'sell', replenished,
      refillCount: replenished ? 2 : 0, refillUsd: replenished ? 1200 : 0, flowUsd: -1000,
      ofiUsd: 1000, distanceBps: -.5, spreadBps: 1, volatilityBps: 2, depthUsd: 100_000, printUsd: 2000,
      imbalance: 0, net: replenished ? [3, 4, 5] : [-1, -1, -1], baseline: [0, 0, 0], mid: [15, 16, 17],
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
