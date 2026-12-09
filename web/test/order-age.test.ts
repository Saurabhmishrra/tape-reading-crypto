// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import * as hyperliquid from '../src/feeds/hyperliquid';
import { VenueBook } from '../src/book/venueBook';
import { ladderBins } from '../src/engine/ladder';
import { VENUES } from '../src/config';
import { ageAlpha, drawLadder, fmtAge, ladderView, orderTip, ORDERS_NOTE, slivers } from '../src/ui/rail/bookLadder';
import type { LadderSnapshot } from '../src/ui/rail/bookLadder';
import type { BinOrders, LadderOrders } from '../src/engine/ladder';
import { istHm } from '../src/ui/map/renderer';
import type { BookMsg } from '../src/feeds/types';

describe('Hyperliquid parse: order counts', () => {
  const raw = (levels: unknown) => JSON.stringify({ channel: 'l2Book', data: { coin: 'BTC', time: 5, levels } });
  const lv = [[{ px: '100', sz: '2', n: 3 }, { px: '99', sz: '1', n: 1 }], [{ px: '101', sz: '4', n: 2 }, { px: '102', sz: '1', n: 0 }]];
  it('reads n per price on native precision', () => {
    const [m] = hyperliquid.parse(raw(lv), { coin: 'BTC' }) as BookMsg[];
    expect(m!.counts!.bids.get(100)).toBe(3);
    expect(m!.counts!.bids.get(99)).toBe(1);
    expect(m!.counts!.asks.get(101)).toBe(2);
    expect(m!.counts!.asks.has(102)).toBe(false);
  });
  it('leaves counts unset on rounded precision', () => {
    const [m] = hyperliquid.parse(raw(lv), { coin: 'BTC', precision: 'rounded' }) as BookMsg[];
    expect(m!.counts).toBeUndefined();
  });
});

describe('ladder carries age', () => {
  const NOW = 1_700_000_000_000;
  it('top entries carry since and early; extension prices have unknown age', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const b = new VenueBook('bybit_perp');
      const msg = (o: Partial<BookMsg>): BookMsg => ({ kind: 'snapshot', venue: 'bybit_perp', coin: 'BTC', t: 1, seq: 1,
        bids: [[99_995, 1]], asks: [[100_005, 1]], ...o });
      b.apply(msg({}));
      vi.setSystemTime(NOW + 4000);
      b.apply(msg({ kind: 'delta', seq: 2, bids: [[99_995, 3]], asks: [] }));
      const x = new VenueBook('okx_perp');
      x.apply({ ...msg({ seq: 1, prevSeq: 0, bids: [[99_994, 1]], asks: [[100_006, 1]] }), venue: 'okx_perp' });
      x.extend({ ...msg({ bids: [[99_990, 2]], asks: [] }), venue: 'okx_perp' });
      const L = ladderBins([b, x], 'BTC', 100_000);
      const bin = Math.floor((99_995 - L.p0) / 10) - L.orders!.lo;
      const cell = L.orders!.bids[bin]!;
      const bybit = VENUES.findIndex(v => v.id === 'bybit_perp');
      expect(cell.top.find(t => t[1] === bybit && t[0] > 99_995 * 1.5)).toEqual([99_995 * 2, bybit, NOW + 4000, false]);
      const early = cell.top.find(t => t[1] === bybit && t[0] === 99_995);
      expect(early).toEqual([99_995, bybit, NOW, true]);
      const ext = cell.top.filter(t => t[1] !== bybit);
      expect(ext.some(t => t[2] === null)).toBe(true);
      expect(structuredClone(L)).toEqual(L);
    } finally { vi.useRealTimers(); }
  });
});

describe('ageAlpha', () => {
  it('is low at 0 s, solid at 5 minutes, monotonic, and higher for the biggest order', () => {
    expect(ageAlpha(0, false)).toBeCloseTo(0.25, 3);
    expect(ageAlpha(0, true)).toBeCloseTo(0.55, 3);
    expect(ageAlpha(300_000, false)).toBeCloseTo(0.7, 3);
    expect(ageAlpha(300_000, true)).toBeCloseTo(1, 3);
    expect(ageAlpha(3_600_000, false)).toBeCloseTo(0.7, 3);
    let prev = -1;
    for (const s of [0, 1, 5, 20, 60, 120, 299, 300, 1000]) {
      const a = ageAlpha(s * 1000, false);
      expect(a).toBeGreaterThanOrEqual(prev);
      expect(ageAlpha(s * 1000, true)).toBeGreaterThan(a);
      prev = a;
    }
    expect(ageAlpha(-5000, false)).toBeCloseTo(0.25, 3);
  });
});

describe('order tip', () => {
  const venue = VENUES.findIndex(v => v.id === 'binance_perp');
  const label = VENUES[venue]!.label;
  it('formats ages', () => {
    expect(fmtAge(42_000)).toBe('42s');
    expect(fmtAge(400_000)).toBe('6m 40s');
    expect(fmtAge(4_320_000)).toBe('1h 12m');
    expect(fmtAge(59_999)).toBe('59s');
    expect(fmtAge(3_599_000)).toBe('59m 59s');
  });
  it('shows resting time, since-before for early, and omits unknown age', () => {
    const now = 1_700_000_000_000;
    expect(orderTip([1_900_000, venue, now - 400_000, false], now)).toBe(`Biggest order $1.9M on ${label} · resting 6m 40s`);
    expect(orderTip([1_900_000, venue, now - 400_000, true], now))
      .toBe(`Biggest order $1.9M on ${label} · resting since before ${istHm(now - 400_000)}`);
    expect(orderTip([1_900_000, venue, null, false], now)).toBe(`Biggest order $1.9M on ${label}`);
    expect(orderTip([1_900_000, venue], now)).toBe(`Biggest order $1.9M on ${label}`);
  });
  it('the note explains shading and Hyperliquid counts', () => {
    expect(ORDERS_NOTE).not.toContain('Hyperliquid counts each price as one order');
    expect(ORDERS_NOTE).toContain('Hyperliquid reports how many orders sit at each price');
    expect(ORDERS_NOTE).toContain('Binance doesn');
  });
});

describe('slivers shade by age', () => {
  const now = 1_700_000_000_000;
  const alpha = (e: HTMLElement) => Number(/rgba\([^)]*,\s*([\d.]+)\)/.exec(e.style.background)?.[1]);
  const o: BinOrders = { top: [[1_000_000, 0, now - 300_000, false], [500_000, 0, now, false], [400_000, 0, null, false]], rest: 0 };
  it('older is more solid, biggest higher, unknown age keeps the stylesheet shade', () => {
    const els = slivers(o, 100, true, 'bid', now);
    expect(els).toHaveLength(3);
    expect(alpha(els[0]!)).toBeCloseTo(1, 2);
    expect(alpha(els[1]!)).toBeCloseTo(0.25, 2);
    expect(els[2]!.style.background).toBe('');
    const aged = slivers({ top: [[1, 0, now - 300_000, false], [1, 0, now - 5_000, false]], rest: 0 }, 100, false, 'ask', now);
    expect(alpha(aged[0]!)).toBeGreaterThan(alpha(aged[1]!));
  });
  it('the rest sliver has no inline shade', () => {
    const els = slivers({ top: [[1_000_000, 0, now, false]], rest: 500_000 }, 100, false, 'bid', now);
    expect(els[1]!.className).toBe('rest');
    expect(els[1]!.style.background).toBe('');
  });
  it('draws the tooltip from the biggest order', () => {
    const lo = 0;
    const orders: LadderOrders = { lo, bids: Array.from({ length: 81 }, (_, i) => i === 40 ? { top: [[1_900_000, 0, Date.now() - 400_000, false]], rest: 0 } : null),
      asks: Array.from({ length: 81 }, () => null) };
    const s = { kind: 'ladder', coin: 'BTC', venue: 'all', t: Date.now(), p0: 44_600, bin: 10,
      bids: Array.from({ length: 81 }, (_, i) => i === 40 ? 1_900_000 : 0), asks: Array.from({ length: 81 }, () => 0),
      tradedBuy: [], tradedSell: [], orders } as unknown as LadderSnapshot;
    const body = document.createElement('div');
    drawLadder(body, ladderView(s, [], 45_005, new Map(), 5), { coin: 'BTC', refTitle: '' });
    const tip = (body.querySelector('.cell.bid[data-tip]') as HTMLElement).dataset.tip!;
    expect(tip).toMatch(/^Biggest order \$1\.9M on .+ · resting 6m 4\ds$/);
  });
});
