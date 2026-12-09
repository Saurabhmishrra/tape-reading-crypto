import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { VenueBook } from '../src/book/venueBook';
import * as hl from '../src/feeds/hyperliquid';
import type { BookMsg, FeedEvent } from '../src/feeds/types';
import type { VenueId } from '../src/types';
import { CaptureReplay } from '../src/research/replay';
import { MarketRecorder, captureSessions, readCapture } from '../src/research/storage';

function native(coin: string, price: number, size: number, n: number, t: number): BookMsg {
  const level = (px: number) => ({ px: String(px), sz: String(size), n });
  const raw = { channel: 'l2Book', data: { coin, time: t, levels: [[level(price)], [level(price * 1.01)]] } };
  const [event] = hl.parse(JSON.stringify(raw), { coin });
  if (event?.kind !== 'snapshot') throw new Error('Expected native snapshot');
  return event;
}

async function roundTrip(make: (t: number) => BookMsg) {
  const now = Date.now() - 1_000;
  const rec = new MarketRecorder('BTC');
  await rec.loaded;
  rec.setRecording(true);
  rec.checkpoint(now, () => []);
  rec.record({ at: now + 1, kind: 'book', book: make(now + 1), clock: { received: now + 1, exchange: now + 1 } });
  await rec.close();
  const [session] = await captureSessions('BTC');
  const { events } = await readCapture(session!.session, now, now + 1);
  const replay = new CaptureReplay(events);
  replay.seek(now + 1);
  return replay.view('hyperliquid_perp', now + 1);
}

it('keeps order counts through a stored capture', async () => {
  const at = await roundTrip(t => native('BTC', 50_000, 300, 3, t));
  expect(at.book.orders('bid', 50_000)).toHaveLength(3);
});

it('replays a legacy capture whose counts were saved as {}', async () => {
  const at = await roundTrip(t => {
    const msg = native('BTC', 50_000, 3, 3, t);
    return { ...msg, counts: { bids: {}, asks: {} } } as unknown as BookMsg;
  });
  expect(at.live).toBe(true);
  expect(at.book.bestBid()).toBe(50_000);
});

it('keeps both sides counts when converting a 1,000-token contract', async () => {
  vi.stubGlobal('self', globalThis);
  try {
    const { Market } = await import('../src/worker/engine.worker');
    const now = Date.now();
    const market = new Market('PEPE', () => now, { coin: 'PEPE', oi: {}, oi_usd: 100_000_000, price: 0.00001,
      feeds: { hyperliquid_perp: { wire: 'kPEPE', units: 1000, scale: 1, linear: true } } });
    const worker = market as unknown as { events(items: FeedEvent[]): void; books: Map<VenueId, VenueBook> };
    worker.events([native('kPEPE', .01, 300, 3, now)]);
    const held = worker.books.get('hyperliquid_perp')!;
    for (const [side, px] of [['bid', held.bestBid()!], ['ask', held.bestAsk()!]] as const) {
      const sizes = held.orders(side, px);
      expect(sizes).toHaveLength(3);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(300_000);
    }
  } finally { vi.unstubAllGlobals(); }
});
