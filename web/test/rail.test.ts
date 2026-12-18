// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/app/state';
import type { TapeNote } from '../src/app/state';
import type { Grade } from '../src/grade/gradeFor';
import type { Hit } from '../src/app/hits';
import { detectHits } from '../src/app/hits';
import type { Level, Trade } from '../src/types';
import type { GradedLevel } from '../src/ui/map/renderer';
import { drawLadder, LADDER_ROWS, ladderView, mountBookLadder, ORDERS_NOTE, tradedMap } from '../src/ui/rail/bookLadder';
import type { LadderSnapshot } from '../src/ui/rail/bookLadder';
import type { BinOrders, LadderOrders } from '../src/engine/ladder';
import { VENUES } from '../src/config';
import { fmtPx, istClock } from '../src/ui/rail/format';
import { fullPrice, priceDigits } from '../src/app/ladderModel';
import { noteFor } from '../src/ui/rail/notes';
import { TAPE_ROWS, TapeList } from '../src/ui/rail/tapeList';

const lv = (id: string, price: number, grade: Partial<Grade> = {}, o: Partial<Level> = {}): GradedLevel => ({
  id, coin: 'BTC', type: 'stop_cluster', scope: null as never, side: 'support', price, lo: price, hi: price, far: null,
  usd: 2_200_000, name: null, source: 'hyperliquid',
  grade: { state: 'breaks', d: -0.31, n: 377, source: 'ref', ...grade }, ...o,
});
const snap = (o: Partial<LadderSnapshot> = {}): LadderSnapshot => {
  const bids = new Array(81).fill(0), asks = new Array(81).fill(0);
  for (let i = 0; i <= 40; i++) bids[i] = 100_000 + i * 1000;
  for (let i = 40; i < 81; i++) asks[i] = 50_000;
  return { kind: 'ladder', coin: 'BTC', venue: 'all', t: Date.now(), p0: 44_600, bin: 10, bids, asks,
    tradedBuy: new Array(81).fill(0), tradedSell: new Array(81).fill(0), ...o } as LadderSnapshot;
};
const MID = 45_003; // bin index 40 (price 45,000); the 23 rows are 44,890 to 45,110
const ROWS = 23; // geometry tests use a fixed 23-row window; the app default is LADDER_ROWS

describe('ladderView', () => {
  it('defaults to LADDER_ROWS (15) rows with the mid bin in the middle', () => {
    expect(LADDER_ROWS).toBe(15);
    const rows = ladderView(snap(), [], MID, new Map());
    expect(rows).toHaveLength(15);
    expect(rows.findIndex(r => r.kind === 'row' && r.mid)).toBe(7);
  });
  it('draws 23 rows centred on the mid bin, highest price first', () => {
    const rows = ladderView(snap(), [], MID, new Map(), ROWS);
    expect(rows).toHaveLength(23);
    const prices = rows.map(r => r.kind === 'row' ? r.price : NaN);
    expect(prices[0]).toBe(45_110);
    expect(prices[22]).toBe(44_890);
    expect(rows.findIndex(r => r.kind === 'row' && r.mid)).toBe(11);
  });
  it('gives bids at or below mid and asks at or above it, sqrt-scaled to the largest visible row', () => {
    const rows = ladderView(snap(), [], MID, new Map(), ROWS).filter(r => r.kind === 'row') as Extract<ReturnType<typeof ladderView>[number], { kind: 'row' }>[];
    expect(rows[0]!.bid).toBe(0);
    expect(rows[0]!.ask).toBe(50_000);
    expect(rows[22]!.ask).toBe(0);
    const mid = rows[11]!;
    expect(mid.bid).toBe(140_000);
    expect(mid.bidPct).toBeCloseTo(100, 5);
    expect(rows[0]!.askPct).toBeCloseTo(100 * Math.sqrt(50_000 / 140_000), 5);
  });
  it('puts a band in the row that holds the level', () => {
    const rows = ladderView(snap(), [lv('a', 45_053)], MID, new Map(), ROWS);
    const at = rows.find(r => r.kind === 'row' && r.price === 45_050);
    expect(at && at.kind === 'row' && at.bands.map(b => b.id)).toEqual(['a']);
    expect(rows.flatMap(r => r.kind === 'row' ? r.bands : [])).toHaveLength(1);
  });
  it('pins the nearest level above and below with a signed % distance', () => {
    const levels = [lv('far-up', 45_900), lv('near-up', 45_300), lv('near-dn', 44_500), lv('far-dn', 44_000)];
    const rows = ladderView(snap(), levels, MID, new Map(), ROWS);
    const first = rows[0]!, last = rows[rows.length - 1]!;
    expect(first.kind === 'pinned' && first.band.id).toBe('near-up');
    expect(first.kind === 'pinned' && first.distPct).toBeCloseTo((45_300 / MID - 1) * 100, 6);
    expect(last.kind === 'pinned' && last.band.id).toBe('near-dn');
    expect(last.kind === 'pinned' && last.distPct).toBeLessThan(0);
    expect(rows.filter(r => r.kind === 'pinned')).toHaveLength(2);
  });
  it('reads traded USD per bin and caps the bar at 28 px', () => {
    const s = snap({ tradedBuy: Object.assign(new Array(81).fill(0), { 40: 9_000_000, 41: 90_000 }) });
    const rows = ladderView(s, [], MID, tradedMap(s), ROWS).filter(r => r.kind === 'row') as { buy: number; buyPx: number; price: number }[];
    expect(rows.find(r => r.price === 45_000)!.buyPx).toBe(28);
    expect(rows.find(r => r.price === 45_010)!.buyPx).toBeCloseTo(Math.sqrt(90_000) / 30, 6);
  });
  it('is empty without a snapshot or a price', () => {
    expect(ladderView(null, [], MID, new Map(), ROWS)).toEqual([]);
    expect(ladderView(snap(), [], 0, new Map())).toEqual([]);
  });
  it('draws bands with the grade line, the ref marker and its sample window', () => {
    const rows = ladderView(snap(), [lv('a', 45_053), lv('up', 45_300, { state: 'collecting', d: null, n: 7, source: 'live' })], MID, new Map(), ROWS);
    const body = document.createElement('div');
    drawLadder(body, rows, { coin: 'BTC', refTitle: 'Graded on the reference sample, 6 Dec 2025 to 6 Dec 2026' });
    const bands = [...body.querySelectorAll('.band')];
    expect(bands).toHaveLength(2);
    const pinned = body.querySelector('.band.pinned')!;
    expect(pinned.textContent).toContain('Stops');
    expect(pinned.textContent).toContain('45,300, +0.66%');
    expect(pinned.textContent).toContain('Collecting 7 of 20');
    expect(pinned.textContent).not.toContain(', n ');
    const inline = body.querySelector('.band.breaks')!;
    expect(inline.textContent).toContain('Held 31 pts less often than random, n 377');
    expect(inline.querySelector('.ref')!.getAttribute('title')).toBe('Graded on the reference sample, 6 Dec 2025 to 6 Dec 2026');
    expect(body.querySelector('.band.collecting .ref')).toBeNull();
  });
  it('shows no grade line for a level that behaves like a random price', () => {
    const rows = ladderView(snap(), [lv('r', 45_053, { state: 'random', d: 0.01, n: 130, source: 'ref' })], MID, new Map(), ROWS);
    const body = document.createElement('div');
    drawLadder(body, rows, { coin: 'BTC', refTitle: 'ref' });
    const band = body.querySelector('.band.random')!;
    expect(band.textContent).toContain('Stops');
    expect(band.querySelector('.g')).toBeNull();
    expect(band.textContent).not.toContain('random');
  });
});

describe('estimated orders in the bars', () => {
  // bins 36..44 (prices 44,960..45,040); bid side is bins <= 40, ask side bins >= 40.
  const bo = (top: [number, number][], rest = 0): BinOrders => ({ top, rest });
  const withOrders = (bids: Record<number, BinOrders>, asks: Record<number, BinOrders>): LadderSnapshot => {
    const lo = 30, n = 21;
    const o: LadderOrders = { lo, bids: Array.from({ length: n }, (_, i) => bids[lo + i] ?? null),
      asks: Array.from({ length: n }, (_, i) => asks[lo + i] ?? null) };
    return snap({ orders: o });
  };
  const draw = (s: LadderSnapshot) => {
    const body = document.createElement('div');
    drawLadder(body, ladderView(s, [], MID, new Map(), ROWS), { coin: 'BTC', refTitle: '' });
    return body;
  };
  const cellAt = (body: HTMLElement, price: number, side: 'bid' | 'ask') => {
    const rows = [...body.querySelectorAll('.lrow')];
    const r = rows[(45_110 - price) / 10]!;
    return r.querySelector(`.cell.${side}`) as HTMLElement;
  };
  const widths = (cell: HTMLElement) => [...cell.querySelectorAll('.bar i')].map(e => parseFloat((e as HTMLElement).style.width));

  it('draws one sliver per order, biggest first, widths descending', () => {
    const s = withOrders({ 38: bo([[1_000_000, 0], [600_000, 1], [400_000, 2]]) }, {});
    const cell = cellAt(draw(s), 44_980, 'bid');
    const slivers = [...cell.querySelectorAll('.bar i')];
    expect(slivers).toHaveLength(3);
    const w = widths(cell);
    expect(w[0]!).toBeGreaterThan(w[1]!);
    expect(w[1]!).toBeGreaterThan(w[2]!);
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 0);
  });
  it('gives exactly one bid and one ask sliver the top class, the largest orders', () => {
    const s = withOrders(
      { 38: bo([[1_000_000, 0]]), 39: bo([[3_000_000, 0], [100_000, 1]]) },
      { 41: bo([[500_000, 0]]), 43: bo([[800_000, 0]]) });
    const body = draw(s);
    expect(body.querySelectorAll('.cell.bid .bar i.top')).toHaveLength(1);
    expect(body.querySelectorAll('.cell.ask .bar i.top')).toHaveLength(1);
    expect(cellAt(body, 44_990, 'bid').querySelector('.bar i.top')).not.toBeNull();
    expect(cellAt(body, 45_030, 'ask').querySelector('.bar i.top')).not.toBeNull();
    expect(cellAt(body, 44_980, 'bid').querySelector('.bar i.top')).toBeNull();
  });
  it('breaks ties toward the top row', () => {
    const s = withOrders({ 38: bo([[1_000_000, 0]]), 39: bo([[1_000_000, 0]]) }, {});
    const body = draw(s);
    expect(cellAt(body, 44_990, 'bid').querySelector('.bar i.top')).not.toBeNull();
    expect(cellAt(body, 44_980, 'bid').querySelector('.bar i.top')).toBeNull();
  });
  it('marks the second order even in the same row or a tie', () => {
    const body = draw(withOrders({ 39: bo([[1_000_000, 0], [1_000, 1]]) },
      { 41: bo([[500_000, 0]]), 43: bo([[500_000, 0]]) }));
    expect(body.querySelectorAll('button.cell .runner')).toHaveLength(2);
    expect(cellAt(body, 44_990, 'bid').querySelector('.top + .runner')).not.toBeNull();
    expect(cellAt(body, 45_010, 'ask').querySelector('.runner')).not.toBeNull();
  });
  it('merges a tiny order outside the top two into the rest sliver', () => {
    const s = withOrders({ 38: bo([[2_000_000, 0]]), 39: bo([[1_000_000, 0], [1_000, 1]], 5_000) }, {});
    const cell = cellAt(draw(s), 44_990, 'bid');
    const slivers = [...cell.querySelectorAll('.bar i')];
    expect(slivers).toHaveLength(2);
    expect(slivers[1]!.classList.contains('rest')).toBe(true);
    expect(widths(cell)[1]!).toBeCloseTo(100 * 6_000 / 1_006_000, 1);
  });
  it('always gives the marked biggest order its own top sliver, even when tiny', () => {
    const s = withOrders({ 39: bo([[1_000, 0]], 5_000_000) }, {});
    const body = draw(s);
    expect(body.querySelectorAll('.cell.bid .bar i.top')).toHaveLength(1);
    expect(cellAt(body, 44_990, 'bid').querySelectorAll('.bar i')).toHaveLength(2);
  });
  it('draws a single rest sliver and no title for empty top with rest', () => {
    const cell = cellAt(draw(withOrders({ 39: bo([], 80_000) }, {})), 44_990, 'bid');
    expect(cell.querySelectorAll('.bar i')).toHaveLength(1);
    expect(cell.querySelector('.bar i.rest')).not.toBeNull();
    expect(cell.dataset.tip).toBeUndefined();
  });
  it('tags a bar cell with its biggest order and venue', () => {
    const bi = VENUES.findIndex(v => v.id === 'binance_perp');
    const s = withOrders({ 39: bo([[2_100_000, bi]]) }, { 41: bo([[900_000, -1]]) });
    const body = draw(s);
    expect(cellAt(body, 44_990, 'bid').dataset.tip).toBe('Biggest order $2.1M on Binance perp · estimated age unknown');
    expect(cellAt(body, 45_010, 'ask').dataset.tip).toBe('Biggest order $900K · estimated age unknown');
    expect(body.querySelector('.cell[title]')).toBeNull();
  });
  it('draws one plain sliver and no title without orders', () => {
    const body = draw(snap());
    const cell = cellAt(body, 44_990, 'bid');
    expect(cell.querySelectorAll('.bar i')).toHaveLength(1);
    expect(cell.dataset.tip).toBeUndefined();
    expect(body.querySelector('.bar i.top')).toBeNull();
  });
  it('draws a plain sliver for a null entry inside the orders window', () => {
    const s = withOrders({ 39: bo([[2_100_000, 0]]) }, {});
    const body = draw(s);
    expect(cellAt(body, 44_980, 'bid').querySelectorAll('.bar i')).toHaveLength(1);
    expect(cellAt(body, 44_980, 'bid').dataset.tip).toBeUndefined();
  });
  it('draws a plain sliver for a drawn bin below the orders window', () => {
    // The window starts at bin 30 (44,900); the 23-row view reaches bin 29 (44,890), which has bars but no detail.
    const body = draw(withOrders({ 30: bo([[2_100_000, 0]]) }, {}));
    expect(cellAt(body, 44_900, 'bid').dataset.tip).toBe('Biggest order $2.1M on Binance perp · estimated age unknown'); // venue index 0
    const below = cellAt(body, 44_890, 'bid');
    expect(below.querySelector('em')).not.toBeNull();
    expect(below.querySelectorAll('.bar i')).toHaveLength(1);
    expect(below.dataset.tip).toBeUndefined();
  });
});

describe('book and levels panel', () => {
  it('shows the sub label, and the venue select sets ladderVenue', () => {
    const store = createStore('BTC');
    const root = document.createElement('section');
    mountBookLadder(root, store);
    expect(root.querySelector('.sub')!.textContent).toBe('$10 rows');
    const est = root.querySelector('.est')!;
    expect(est.textContent).toBe('Orders estimated');
    expect(est.getAttribute('title')).toBe(ORDERS_NOTE);
    const sel = root.querySelector('select')!;
    expect(sel.options).toHaveLength(13);
    sel.value = 'okx_perp';
    sel.dispatchEvent(new Event('change'));
    expect(store.get().ladderVenue).toBe('okx_perp');
  });
});

describe('ladder tooltip', () => {
  const bo = (top: [number, number][], rest = 0): BinOrders => ({ top, rest });
  const withBig = (usd: number): LadderSnapshot => {
    const lo = 30, n = 21;
    const bids = Array.from({ length: n }, (_, i) => (lo + i === 39 ? bo([[usd, 0]]) : null));
    return snap({ orders: { lo, bids, asks: Array.from({ length: n }, () => null) } });
  };
  const setup = () => {
    const store = createStore('BTC');
    const root = document.createElement('section');
    document.body.append(root);
    store.set({ lastPx: MID, ladder: withBig(2_100_000) });
    const view = mountBookLadder(root, store);
    const cell = () => root.querySelector<HTMLElement>('.lrow[data-px="44990"] .cell.bid')!;
    const tip = root.querySelector<HTMLElement>('.ltip')!;
    return { store, root, view, cell, tip };
  };
  it('shows on hover with the biggest order, follows a re-render, and hides on leave', () => {
    const { store, root, view, cell, tip } = setup();
    expect(tip.hidden).toBe(true);
    expect(root.querySelector('.cell[title]')).toBeNull();
    cell().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toMatch(/^Biggest order \$2\.1M/);
    store.set({ ladder: withBig(3_400_000) });
    view.render();
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toMatch(/^Biggest order \$3\.4M/);
    store.set({ ladder: snap() });
    view.render();
    expect(tip.hidden).toBe(true);
    store.set({ ladder: withBig(3_400_000) });
    view.render();
    expect(tip.hidden).toBe(false); // the pointer is still there, so detail coming back shows it again
    view.destroy();
  });
  it('hides and forgets on mouseleave', () => {
    const { store, root, view, cell, tip } = setup();
    cell().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    root.querySelector('.lbody')!.dispatchEvent(new MouseEvent('mouseleave'));
    expect(tip.hidden).toBe(true);
    store.set({ ladder: withBig(3_400_000) });
    view.render();
    expect(tip.hidden).toBe(true);
    view.destroy();
  });
});

const hitOf = (level: GradedLevel, t = 1): Hit => ({ t, levelId: level.id, px: level.price, side: 'sell', usd: 1e5, sweep: false, level });
const hit = (level: GradedLevel): TapeNote => ({ kind: 'hit', ...hitOf(level) });

describe('noteFor', () => {
  const stops = (g: Partial<Grade>) => lv('h', 45_780, g);
  it('words a breaks hit', () => {
    expect(noteFor(hit(stops({})), 'BTC')).toEqual({
      cls: 'breaks', bold: 'Hit Stops $2.2M at 45,780.', rest: ' This level type held 31 pts less often than random.' });
  });
  it('words a holds hit with a holds class', () => {
    const n = noteFor(hit(stops({ state: 'holds', d: 0.12 })), 'BTC');
    expect(n.cls).toBe('holds');
    expect(n.rest).toBe(' This level type held 12 pts more often than random.');
  });
  it('words a random hit', () => {
    const n = noteFor(hit(stops({ state: 'random', d: 0.01 })), 'BTC');
    expect(n.cls).toBe('');
    expect(n.rest).toBe(' No clear difference from random.');
  });
  it('words a collecting hit', () => {
    const n = noteFor(hit(stops({ state: 'collecting', d: null, n: 7 })), 'BTC');
    expect(n.rest).toBe(' Grading this one: 7 of 20 episodes so far.');
  });
  it('words a multi-venue sweep, with the move in whole dollars', () => {
    const n = noteFor({ kind: 'sweep', t: 1, side: 'sell', usd: 2_000_000, venues: ['binance_perp', 'okx_perp', 'bybit_perp', 'hyperliquid_perp'],
      pxFrom: 45_100, pxTo: 45_088.4, prints: 9 }, 'BTC');
    expect(n).toEqual({ cls: 'sweep-s', bold: 'Sell sweep across 4 venues',
      rest: ', $2.0M in under 100 ms. Moved price down about 12 dollars.' });
  });
  it('words a single-venue sweep, with ETH cents, and omits a zero move', () => {
    const base = { kind: 'sweep' as const, t: 1, side: 'buy' as const, usd: 1_200_000, venues: ['binance_perp' as const], prints: 3 };
    expect(noteFor({ ...base, pxFrom: 2000, pxTo: 2000.456 }, 'ETH')).toEqual({ cls: 'sweep-b', bold: 'Buy sweep on Binance perp',
      rest: ', $1.2M in under 100 ms. Moved price up about 0.46 dollars.' });
    expect(noteFor({ ...base, pxFrom: 100_000, pxTo: 100_000.3 }, 'BTC').rest).toBe(', $1.2M in under 100 ms.');
    expect(noteFor({ ...base, pxFrom: 2000, pxTo: 2000 }, 'ETH').rest).toBe(', $1.2M in under 100 ms.');
    expect(noteFor({ ...base, pxFrom: 2000, pxTo: 2000 }, 'ETH').bold).toBe('Buy burst on Binance perp');
    expect(noteFor({ ...base, pxFrom: 2000, pxTo: 2000, prints: 1 }, 'ETH').bold).toBe('Buy print on Binance perp');
  });
  it('words absorb notes on both sides, without the Study clause', () => {
    const a = { kind: 'absorb' as const, t: 1, venue: 'binance_perp' as const, px: 45_990, refills: 3 };
    expect(noteFor({ ...a, side: 'bid', takerUsd: 640_000 }, 'BTC')).toEqual({
      cls: 'absorb', bold: 'Bid refilled 3 times at 45,990', rest: ' while $640K sold into it.' });
    expect(noteFor({ ...a, side: 'ask', px: 46_010, takerUsd: 410_000 }, 'BTC')).toEqual({
      cls: 'absorb', bold: 'Ask refilled 3 times at 46,010', rest: ' while $410K bought into it.' });
  });
});

const trade = (t: number, usd: number, extra: Partial<Trade> = {}): Trade =>
  ({ venue: 'binance_perp', coin: 'BTC', t, px: 45_000 + t, usd, side: 'buy', ...extra });
const mount = (coin: 'BTC' | 'ETH' = 'BTC', mode: 'trades' | 'events' = 'trades') => {
  const store = createStore(coin);
  const root = document.createElement('section');
  const list = new TapeList(root, store, mode);
  const rows = () => [...root.querySelectorAll('.tlist > .trow')] as HTMLElement[];
  const chips = () => [...root.querySelectorAll('.chips button')] as HTMLButtonElement[];
  return { store, root, list, rows, chips };
};
const sweepNote = (t: number) => ({ t, side: 'sell' as const, usd: 2e6, venues: ['binance_perp' as const, 'okx_perp' as const], pxFrom: 1, pxTo: 0, prints: 4 });

describe('tape expand button', () => {
  const mountInRail = () => {
    const m = mount();
    const rail = document.createElement('aside');
    rail.className = 'rail';
    rail.append(m.root);
    const btn = () => m.root.querySelector<HTMLButtonElement>('.tape-expand')!;
    return { ...m, rail, btn };
  };
  const esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  it('trades mode has the button, collapsed by default; events mode has none', () => {
    const { btn } = mountInRail();
    expect(btn().getAttribute('aria-pressed')).toBe('false');
    expect(btn().getAttribute('aria-label')).toBe('Expand the tape');
    expect(btn().title).toBe('Expand the tape');
    expect(mount('BTC', 'events').root.querySelector('.tape-expand')).toBeNull();
  });
  it('toggles tape-max on the rail and the labels', () => {
    const { rail, btn } = mountInRail();
    btn().click();
    expect(rail.classList.contains('tape-max')).toBe(true);
    expect(btn().getAttribute('aria-pressed')).toBe('true');
    expect(btn().getAttribute('aria-label')).toBe('Show book and events');
    btn().click();
    expect(rail.classList.contains('tape-max')).toBe(false);
    expect(btn().getAttribute('aria-pressed')).toBe('false');
    expect(btn().getAttribute('aria-label')).toBe('Expand the tape');
  });
  it('Escape collapses while expanded and does nothing while collapsed', () => {
    const { rail, btn } = mountInRail();
    expect(() => esc()).not.toThrow();
    expect(rail.classList.contains('tape-max')).toBe(false);
    btn().click();
    esc();
    expect(rail.classList.contains('tape-max')).toBe(false);
    expect(btn().getAttribute('aria-pressed')).toBe('false');
  });
  it('a coin switch keeps the expanded state', () => {
    const { store, rail, btn } = mountInRail();
    btn().click();
    store.setCoin('ETH');
    expect(rail.classList.contains('tape-max')).toBe(true);
    expect(btn().getAttribute('aria-pressed')).toBe('true');
  });
});

describe('TapeList', () => {
  it('renders a print that arrived with the feed kind as a four-cell print row, without throwing', () => {
    const { store, list, rows } = mount();
    store.pushTape([{ ...trade(1, 30_000), kind: 'trade' } as unknown as Trade]);
    expect(store.get().tapePrints[0]!.kind).toBe('print');
    expect(() => list.flush()).not.toThrow();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.className).toBe('trow buy');
    expect(rows()[0]!.children).toHaveLength(4);
  });
  it('trades chips are All and $25K+ with $25K+ pressed; events chips are All and Sweeps with All pressed', () => {
    const t = mount();
    expect(t.chips().map(c => c.textContent)).toEqual(['All', '$25K+']);
    expect(t.chips().map(c => c.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    expect(t.root.querySelector('h2')!.textContent).toBe('Tape');
    const e = mount('BTC', 'events');
    expect(e.chips().map(c => c.textContent)).toEqual(['All', 'Sweeps', 'Algos']);
    expect(e.chips().map(c => c.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    expect(e.root.querySelector('h2')!.textContent).toBe('Events');
  });
  it('trades mode never renders a note row, events mode never renders a print row', () => {
    const t = mount();
    t.store.pushTape([trade(1, 300_000)]);
    t.store.pushSweeps([sweepNote(2)]);
    t.list.flush();
    expect(t.rows().map(r => r.className)).toEqual(['trow buy big']);
    const e = mount('BTC', 'events');
    e.store.pushTape([trade(1, 300_000)]);
    e.store.pushSweeps([sweepNote(2)]);
    e.list.flush();
    expect(e.rows().map(r => r.className)).toEqual(['trow note sweep-s']);
  });
  it('events mode shows the empty line with no notes and drops it after a note arrives', () => {
    const { store, list, root } = mount('BTC', 'events');
    expect(root.querySelector('.tempty')!.textContent).toBe('Sweeps, level hits, refills and Hyperliquid algos show here.');
    store.pushSweeps([sweepNote(2)]);
    list.flush();
    expect(root.querySelector('.tempty')).toBeNull();
    expect(mount().root.querySelector('.tempty')).toBeNull();
  });
  it('a coin switch resets both lists to their own defaults', () => {
    const t = mount(), e = mount('BTC', 'events');
    t.chips()[0]!.click(); e.chips()[1]!.click();
    t.store.setCoin('ETH'); e.store.setCoin('ETH');
    expect(t.chips().map(c => c.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    expect(e.chips().map(c => c.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
  });
  it('reads $10K+ on ETH and filters at $10K', () => {
    const { store, list, rows, chips } = mount('ETH');
    expect(chips()[1]!.textContent).toBe('$10K+');
    store.pushTape([trade(1, 9_999, { coin: 'ETH' }), trade(2, 10_000, { coin: 'ETH' })]);
    list.flush();
    expect(rows()).toHaveLength(1);
  });
  it('filters prints by size on the size chip, and All shows all prints', () => {
    const { store, list, rows, chips } = mount();
    store.pushTape([trade(1, 5_000), trade(2, 30_000), trade(4, 260_000)]);
    list.flush();
    expect(rows().map(r => r.className)).toEqual(['trow buy big', 'trow buy']);
    chips()[0]!.click();
    expect(rows()).toHaveLength(3);
    expect(chips().map(c => c.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
  });
  it('shows only sweep notes on Sweeps', () => {
    const { store, list, rows, chips } = mount('BTC', 'events');
    store.pushTape([trade(2, 300_000)]);
    store.pushSweeps([sweepNote(3)]);
    store.pushAbsorbs([{ t: 4, venue: 'okx_perp', side: 'bid', px: 45_000, refills: 2, takerUsd: 1e5 }]);
    list.flush();
    expect(rows()).toHaveLength(2);
    chips()[1]!.click();
    list.flush();
    expect(rows().map(r => r.className)).toEqual(['trow note sweep-s']);
  });
  it('lists newest on top, with time, venue, price and size spans', () => {
    const { store, list, rows } = mount();
    store.pushTape([trade(Date.UTC(2026, 11, 7, 0, 0, 0), 300_000), trade(Date.UTC(2026, 11, 7, 0, 0, 5), 400_000)]);
    list.flush();
    const spans = [...rows()[0]!.querySelectorAll('span')].map(s => s.textContent);
    expect(spans[0]).toBe('05:30:05');
    expect(spans[1]).toBe('BN perp');
    expect(spans[3]).toBe('$400K');
    expect(rows()).toHaveLength(2);
  });
  it('keeps at most 120 rows and the newest ones', () => {
    const { store, list, rows, chips } = mount();
    chips()[0]!.click();
    store.pushTape(Array.from({ length: 300 }, (_, i) => trade(1000 + i, 30_000)));
    list.flush();
    // A 300-print burst keeps the 119 largest (equal sizes: the newest); the summary of the older omitted prints is out of view.
    expect(rows()).toHaveLength(TAPE_ROWS - 1);
    expect(rows()[0]!.querySelector('.pr')!.textContent).toBe((45_000 + 1299).toLocaleString('en-US'));
  });
  it('prepends new rows without rebuilding the old ones', () => {
    const { store, list, rows } = mount();
    store.pushTape([trade(1, 30_000)]);
    list.flush();
    const old = rows()[0]!;
    store.pushTape([trade(2, 30_000)]);
    list.flush();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toBe(old);
    expect(rows()[0]!.classList.contains('fresh')).toBe(true);
  });
  it('updates an absorb note in place when it re-emits', () => {
    const { store, list, rows } = mount('BTC', 'events');
    const a = { t: 4, venue: 'okx_perp' as const, side: 'bid' as const, px: 45_990 };
    store.pushAbsorbs([{ ...a, refills: 2, takerUsd: 400_000 }]);
    list.flush();
    const row = rows()[0]!;
    expect(row.textContent).toContain('refilled 2 times');
    store.pushAbsorbs([{ ...a, refills: 3, takerUsd: 640_000 }]);
    list.flush();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toBe(row);
    expect(row.textContent).toBe('Bid refilled 3 times at 45,990 while $640K sold into it.');
  });
  it('builds notes from text nodes, never HTML', () => {
    const { store, list, rows } = mount('BTC', 'events');
    store.pushHits([hitOf(lv('x', 1))]);
    list.flush();
    expect(rows()[0]!.querySelectorAll('b')).toHaveLength(1);
    store.pushHits([hitOf(lv('y', 1, {}, { name: '<img src=x onerror=1>' }), 6)]);
    list.flush();
    expect(rows()[0]!.querySelector('img')).toBeNull();
    expect(rows()[0]!.textContent).toContain('<img src=x');
  });
  it('clears on a coin switch and goes back to that coin\'s default chip', () => {
    const { store, list, rows, chips } = mount();
    store.pushTape([trade(1, 30_000)]);
    chips()[0]!.click();
    list.flush();
    expect(rows()).toHaveLength(1);
    store.setCoin('ETH');
    expect(rows()).toHaveLength(0);
    expect(chips()[1]!.textContent).toBe('$10K+');
    expect(chips()[1]!.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('hit notes keep their level (R30)', () => {
  it('reads the full note when the level is no longer on the map', () => {
    const { store, list, rows } = mount('BTC', 'events');
    expect(store.get().gradedLevels).toEqual([]);
    store.pushHits([hitOf(lv('gone', 45_780))]);
    list.flush();
    expect(rows()[0]!.textContent).toBe('Hit Stops $2.2M at 45,780. This level type held 31 pts less often than random.');
  });
  it('detectHits copies the level, so changing the source afterwards does not change the hit', () => {
    const level = lv('L1', 45_000);
    const trade: Trade = { venue: 'binance_perp', coin: 'BTC', t: 1_000_000, px: 45_000, usd: 150_000, side: 'buy' };
    const [h] = detectHits([trade], [level], 'BTC', []);
    level.usd = 5; level.name = 'Changed'; level.grade.d = 0.9; level.grade.state = 'holds';
    expect(h!.level).toMatchObject({ id: 'L1', usd: 2_200_000, name: null });
    expect(h!.level.grade).toMatchObject({ state: 'breaks', d: -0.31 });
    expect(noteFor({ kind: 'hit', ...h! }, 'BTC').rest).toContain('held 31 pts less often');
  });
});

describe('absorb note threshold (R29)', () => {
  const a = { t: 4, venue: 'okx_perp' as const, side: 'bid' as const, px: 45_990 };
  it('makes no note below $100K on BTC, one when it crosses, then updates in place', () => {
    const store = createStore('BTC');
    store.pushTape([]);
    store.pushSweeps([sweepNote(9)]);
    store.pushAbsorbs([{ ...a, refills: 2, takerUsd: 186 }]);
    store.pushAbsorbs([{ ...a, refills: 3, takerUsd: 99_999 }]);
    expect(store.get().tapeNotes.filter(n => n.kind === 'absorb')).toHaveLength(0);
    expect(store.get().absorbs).toHaveLength(1);
    store.pushAbsorbs([{ ...a, refills: 4, takerUsd: 100_000 }]);
    // t=4 sits after the t=9 sweep (newest first)
    expect(store.get().tapeNotes.map(n => n.kind)).toEqual(['sweep', 'absorb']);
    store.pushAbsorbs([{ ...a, refills: 5, takerUsd: 150_000 }]);
    const notes = store.get().tapeNotes.filter(n => n.kind === 'absorb');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ refills: 5, takerUsd: 150_000 });
  });
  it('uses $50K on ETH', () => {
    const store = createStore('ETH');
    store.pushAbsorbs([{ ...a, refills: 2, takerUsd: 49_999 }]);
    expect(store.get().tapeNotes).toHaveLength(0);
    store.pushAbsorbs([{ ...a, refills: 3, takerUsd: 50_000 }]);
    expect(store.get().tapeNotes).toHaveLength(1);
  });
});

describe('absorb batches', () => {
  it('makes one note when two re-emits of a cohort cross the threshold in one batch', () => {
    const store = createStore('BTC');
    const a = { t: 4, venue: 'okx_perp' as const, side: 'bid' as const, px: 45_990 };
    store.pushAbsorbs([{ ...a, refills: 2, takerUsd: 120_000 }, { ...a, refills: 3, takerUsd: 180_000 }]);
    const notes = store.get().tapeNotes.filter(n => n.kind === 'absorb');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ refills: 3, takerUsd: 180_000 });
    expect(store.get().absorbs).toHaveLength(1);
  });
});

describe('ladder resets', () => {
  it('clears at once on a coin switch, with the new coin\'s bin size', () => {
    const store = createStore('BTC');
    const root = document.createElement('section');
    const panel = mountBookLadder(root, store);
    store.set({ lastPx: MID, ladder: snap() });
    panel.render();
    expect(root.querySelectorAll('.lrow').length).toBe(LADDER_ROWS);
    store.setCoin('ETH');
    expect(root.querySelector('.rail-wait')!.textContent).toBe('Waiting for the book');
    expect(root.querySelector('.sub')!.textContent).toBe('$0.5 rows');
    expect(root.querySelectorAll('.lrow')).toHaveLength(0);
  });
  it('drops the old venue\'s rows when the new venue has no book after 3 s', () => {
    vi.useFakeTimers();
    try {
      const store = createStore('BTC');
      const root = document.createElement('section');
      mountBookLadder(root, store);
      store.set({ lastPx: MID, ladder: snap() });
      vi.advanceTimersByTime(500);
      expect(root.querySelectorAll('.lrow')).toHaveLength(LADDER_ROWS);
      store.set({ ladderVenue: 'okx_perp' });
      vi.advanceTimersByTime(1000);
      expect(root.querySelectorAll('.lrow')).toHaveLength(LADDER_ROWS);
      vi.advanceTimersByTime(2100);
      expect(root.querySelectorAll('.lrow')).toHaveLength(0);
      expect(root.querySelector('.rail-wait')!.textContent).toBe('Waiting for OKX perp\'s book');
      expect(root.querySelector('.sub')!.textContent).toBe('$10 rows');
      store.set({ ladder: snap({ venue: 'okx_perp' }) });
      vi.advanceTimersByTime(500);
      expect(root.querySelectorAll('.lrow')).toHaveLength(LADDER_ROWS);
    } finally { vi.useRealTimers(); }
  });
  it('A2: an empty ladder, or one older than 3 s, says the book is missing', () => {
    vi.useFakeTimers();
    try {
      const store = createStore('BTC');
      const root = document.createElement('section');
      mountBookLadder(root, store);
      store.set({ lastPx: MID, ladderVenue: 'okx_perp' });
      store.set({ ladder: snap({ venue: 'okx_perp', t: Date.now() }) });
      vi.advanceTimersByTime(500);
      expect(root.querySelectorAll('.lrow')).toHaveLength(LADDER_ROWS);
      // The worker's empty ladder for a venue with no live book.
      store.set({ ladder: snap({ venue: 'okx_perp', t: Date.now(), p0: 0, bids: [], asks: [], tradedBuy: [], tradedSell: [] }) });
      vi.advanceTimersByTime(500);
      expect(root.querySelectorAll('.lrow')).toHaveLength(0);
      expect(root.querySelector('.rail-wait')!.textContent).toBe('Waiting for OKX perp\'s book');
      // Rows come back, then no ladder message at all for 3 s: stale on the page's own clock.
      store.set({ ladder: snap({ venue: 'okx_perp', t: Date.now() }) });
      vi.advanceTimersByTime(500);
      expect(root.querySelectorAll('.lrow')).toHaveLength(LADDER_ROWS);
      vi.advanceTimersByTime(3600);
      expect(root.querySelectorAll('.lrow')).toHaveLength(0);
      expect(root.querySelector('.rail-wait')!.textContent).toBe('Waiting for OKX perp\'s book');
    } finally { vi.useRealTimers(); }
  });
});

it('formats interleaved market precisions and out-of-order timestamps without stale labels', () => {
  for (const price of [48_000.77, 0.0000123456, 1.23456, 3500, 0, 1e-11, 48_000.77]) {
    const expected = (min: number, max = priceDigits(price)) =>
      price.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: max });
    expect(fmtPx('BTC', price)).toBe(expected(0, 0));
    expect(fmtPx('ETH', price)).toBe(expected(2));
    expect(fullPrice(price)).toBe(expected(1));
  }
  expect([999, 1000, 1750, 100].map(istClock)).toEqual(['05:30:00', '05:30:01', '05:30:01', '05:30:00']);
});
