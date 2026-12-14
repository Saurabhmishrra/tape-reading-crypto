import { describe, it, expect } from 'vitest';
import { ArchiveBook } from '../src/server/archiveBook';
import { VenueBook } from '../src/book/venueBook';
import { aggregate } from '../src/book/grid';
import type { BookMsg, Order } from '../src/feeds/types';

const snap: BookMsg = {
  coin: 'ETH', venue: 'bybit_perp', t: 1, seq: 1, kind: 'snapshot',
  bids: [[2000, 3], [1999, 12]], asks: [[2001, 5], [2002, 4]],
};

describe('catalog book parity', () => {
  it('matches the live book after snapshots, changes, deletes, duplicate prices and resets', () => {
    const live = new VenueBook(snap.venue, { guess: false });
    const saved = new ArchiveBook(snap.venue);
    let seed = 888;
    const rand = () => (seed = (seed * 16807) % 2147483647);
    const rows = (side: number, n: number): Order[] => Array.from({ length: n }, () =>
      [2000 + side * (1 + rand() % 1500) / 20, rand() % 9]);
    for (let i = 1; i <= 90; i++) {
      const reset = i % 30 === 1;
      const m: BookMsg = { ...snap, kind: reset ? 'snapshot' : 'delta', seq: i,
        bids: rows(-1, reset ? 1000 : 30), asks: rows(1, reset ? 1000 : 30) };
      expect(saved.apply(m)).toEqual(live.apply(m));
      expect(saved.ready).toBe(live.ready);
      expect(saved.mid()).toBe(live.mid());
      expect(saved.coverage()).toEqual(live.coverage());
      if (i % 10 === 1) {
        for (const side of ['bid', 'ask'] as const) expect([...saved.levels(side)]).toEqual(live.levels(side));
        expect(aggregate([saved], 'ETH', 2000, i)).toEqual(aggregate([live], 'ETH', 2000, i));
      }
    }
  });

  it('discards crossed markets, invalid depth and sequence gaps until another full snapshot', () => {
    const book = new ArchiveBook('okx_perp');
    const first = { ...snap, venue: 'okx_perp' } as const;
    const next = { ...first, kind: 'delta', prevSeq: 1, seq: 2 } as const;
    for (const update of [{ ...next, prevSeq: 0 }, { ...next, invalidDepth: true as const },
      { ...next, bids: [[2002, 5]] as Order[] }]) {
      expect(book.apply(first)).toBe('ok');
      expect(book.apply(update)).toBe('gap');
      expect(book.ready).toBe(false);
      expect(book.apply(next)).toBe('ignored');
    }
  });
});
