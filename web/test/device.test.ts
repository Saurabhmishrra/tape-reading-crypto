import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { VenueBook } from '../src/book/venueBook';
import type { BookMsg } from '../src/feeds/types';
import { PrintEpisodes } from '../src/grade/printEpisodes';
import { summarize, scorecardFromRows } from '../src/grade/stats';
import { DeviceStorage } from '../src/grade/storage';
import { DEPTH_HISTORY_MS, HeatHistory } from '../src/data/heatHistory';
import { WallRegistry, type Wall } from '../src/walls/wallRegistry';

const venue = 'coinbase_spot' as const;
const t0 = 1_800_000_000_000;
const btc = 'BTC' as const;
const wall: Wall = { id: 'wall', venue, side: 'bid', lo: 99_975, hi: 100_000, usd: 30e6, firstSeen: t0, peakUsd: 30e6 };

it('restores the full chart range per coin across cache instances and expires older depth', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  try {
    const factory = new IDBFactory();
    const cache = new HeatHistory(factory);
    const sample = { t: t0, p0: 47_500, bin: 10, bids: new Float32Array([20e6]), asks: new Float32Array(1) };
    await cache.save('BTC', { ...sample, t: t0 - DEPTH_HISTORY_MS - 1000 });
    const previous = { ...sample, t: t0 - 15 * 60_000 };
    await cache.save('BTC', previous);
    await cache.save('ETH', { ...sample, p0: 1800, bin: .5 });
    await cache.save('BTC', sample);
    const reopened = new HeatHistory(factory);
    expect(await reopened.read('BTC', t0)).toEqual([previous, sample]);
    expect(await reopened.read('ETH', t0)).toMatchObject([{ p0: 1800 }]);
    expect(await reopened.read('BTC', t0 + DEPTH_HISTORY_MS + 1000)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('on-device wall grading', () => {
  it('requires full book reach and detects a pull with limited traded volume', () => {
    const r = new WallRegistry(btc), b = new VenueBook(venue);
    const book = (wallSize: number, reach = 99_940): BookMsg => ({
      kind: 'snapshot', venue, coin: btc, t: t0, bids: [[99_990, 2], [99_978, wallSize], [reach, 2]],
      asks: [[100_010, 2], [100_035, 2], [100_077, 2]],
    });
    b.apply(book(200, 99_976));
    r.sample(venue, b, t0);
    expect(r.walls()).toHaveLength(0);
    b.apply(book(200));
    r.sample(venue, b, t0 + 5000);
    expect(r.walls()).toHaveLength(1);
    b.apply(book(60));
    r.sample(venue, b, t0 + 10_000);
    expect(r.events()[0]).toMatchObject({ kind: 'pulled' });
  });

  it('marks gaps stale, scores a pull only on the real wall, and stores the closed rows', async () => {
    const episodes = new PrintEpisodes(btc);
    episodes.onPrice(100_150, t0, [wall]);
    const pending = episodes.takeOpened();
    expect(pending).toHaveLength(4);
    expect(pending.every(r => r.status === 'stale')).toBe(true);
    const stale = episodes.tick(t0 + 60_001);
    expect(stale).toHaveLength(4);
    expect(stale.every(r => r.status === 'stale')).toBe(true);
    const later = new PrintEpisodes(btc);
    later.onPrice(100_150, t0, [wall]);
    later.onWall({ wallId: wall.id, kind: 'pulled', t: t0 + 1000 });
    let rows;
    for (let i = 1; i <= 60; i++) rows = later.onPrice(100_150, t0 + i * 60_000, []);
    expect(rows!.filter(r => r.label === 'pulled')).toHaveLength(1);
    expect(scorecardFromRows(rows!, t0 + 3_600_000).rows[0]).toMatchObject({ n: 0, pulled_share: 1, verdict: 'too_few' });
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const db = new DeviceStorage(new IDBFactory());
      await db.putMany(rows!);
      expect(await db.all()).toHaveLength(4);
      await db.prune(t0 + 3_600_001);
      expect(await db.all()).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
});

it('uses the same paired statistics and holdout decisions as the grader', () => {
  const vectors = JSON.parse(readFileSync(new URL('../../contract/fixtures/stats_vectors.json', import.meta.url), 'utf8'));
  for (const { pairs, expected } of vectors) {
    const stats = summarize(pairs);
    expect(stats).toMatchObject({ n: expected.n, blocks: expected.blocks, verdict: expected.verdict });
    expect(stats.mean).toBeCloseTo(expected.mean, 9);
    if (expected.holdout_mean === null) expect(stats.holdout_mean).toBeNull();
    else expect(stats.holdout_mean).toBeCloseTo(expected.holdout_mean, 9);
  }
});
