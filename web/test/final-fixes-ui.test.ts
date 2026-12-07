// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/app/state';
import { forestRows, renderForest, verdictStatus, verdictWords, type ForestRow } from '../src/ui/lab/forest';
import { mountLab } from '../src/ui/lab/lab';
import { mountVenues } from '../src/ui/venues';
import { renderNotes } from '../src/ui/notes';
import { mountTopbar } from '../src/ui/topbar';
import { mountNearest } from '../src/ui/nearest';
import { MapRenderer } from '../src/ui/map/renderer';
import type { VenueQuality } from '../src/quality/metrics';
import type { ScoreRow, Scorecard } from '../src/types';

const row = (o: Partial<ScoreRow>): ScoreRow => ({
  coin: 'BTC', type: 'forced_flow', scope: 'everyone', side: '*', bucket: '*', n: 100, blocks: 10,
  held_real: 0.5, held_placebo: 0.9, d_held: -0.4, ci: [-0.5, -0.3], holdout_mean: -0.4,
  verdict: 'worse', confirmed: true, swept_real: 0.5, swept_placebo: 0.1,
  rev15_median_bps: 60, rev60_median_bps: 120, pulled_share: null, ...o,
});
const card = (source: Scorecard['source'], rows: ScoreRow[]): Scorecard => ({
  version: 1, source, generated_ms: 0, window: { from_ms: 0, to_ms: 1, days: 1 }, rows,
});
const F = { coin: 'BTC' as const, scope: 'everyone' as const, split: 'none' as const, view: 'held' as const };
const fr = (o: Partial<ForestRow>): ForestRow => ({
  label: 'Stops', part: null, type: 'stop_cluster', d: -0.31, ci: [-0.4, -0.2], real: 0.5, placebo: 0.8, n: 272, verdict: 'worse',
  source: 'live', collecting: false, confirmed: true, rev15: null, rev60: null, pulled: null, ...o,
});

afterEach(() => vi.unstubAllGlobals());

describe('B1: Lab verdicts in grade words, status on its own', () => {
  it('uses the grade words for worse, beats, unclear and too few', () => {
    expect(verdictWords(fr({}))).toBe('held 31 pts less often than random');
    expect(verdictWords(fr({ verdict: 'beats', d: 0.12 }))).toBe('held 12 pts more often than random');
    expect(verdictWords(fr({ verdict: 'unclear', d: 0.01 }))).toBe('held about as often as random');
    expect(verdictWords(fr({ collecting: true, verdict: 'too_few', n: 7, d: null }))).toBe('collecting 7 of 20');
  });
  it('status is historical for the reference, else confirmed or exploratory, only for a real difference', () => {
    expect(verdictStatus(fr({ source: 'ref' }))).toBe('historical');
    expect(verdictStatus(fr({}))).toBe('confirmed');
    expect(verdictStatus(fr({ confirmed: false, verdict: 'beats' }))).toBe('exploratory');
    expect(verdictStatus(fr({ verdict: 'unclear' }))).toBeNull();
    expect(verdictStatus(fr({ collecting: true, verdict: 'too_few' }))).toBeNull();
  });
  it('row labels carry the split as its own field, with no middle-dot join', () => {
    const rows = forestRows(null, card('tape_reader', [row({ side: 'resistance' }), row({ side: 'support' })]), { ...F, split: 'side' });
    expect(rows.map(r => [r.label, r.part])).toEqual([['Forced flow', 'support'], ['Forced flow', 'resistance']]);
  });
  it('the plot draws no middle dots and the verdict column has no status in the words', () => {
    const rows = forestRows(card('grader', [row({})]), card('tape_reader', [row({ side: 'support' })]), { ...F, split: 'side' });
    const text = renderForest(rows, { width: 1200 }).textContent!;
    expect(text).not.toContain('·');
    expect(text).toContain('held 40 pts less often than random');
    expect(text).toContain('historical');
    expect(text).not.toContain('worse than random');
    const swept = renderForest(forestRows(null, card('tape_reader', [row({})]), { ...F, view: 'swept' }), { width: 1200, view: 'swept' });
    expect(swept.textContent).not.toContain('·');
  });
  it('the Lab compact list and device note use grade words, separate spans and no middle dots', () => {
    const panel = document.createElement('div');
    const lab = mountLab(panel);
    lab.setRef(card('tape_reader', [row({}), row({ type: 'wall', scope: null, n: 30 })]));
    lab.setDevice(card('device', [row({ type: 'wall', scope: null, n: 30 })]));
    const compact = panel.querySelector('.lab-compact')!;
    expect(compact.textContent).toContain('held 40 pts less often than random');
    expect(compact.querySelector('.compact-status')!.textContent).toBe('historical');
    expect(compact.querySelector('.compact-ref')!.textContent).toBe('ref');
    expect(compact.querySelector('.compact-label')!.textContent).toBe('Forced flow');
    expect(compact.textContent).not.toContain('·');
    expect(panel.querySelector('.lab-device')!.textContent).not.toContain('·');
    expect(panel.querySelector('.lab-device')!.textContent).toContain('Walls graded on this device');
    expect(panel.querySelector('.lab-device')!.textContent).toContain('held 40 pts less often than random');
  });
});

describe('B2: Hyperliquid has no spread or 10 bps depth', () => {
  const q = (venue: VenueQuality['venue']): VenueQuality => ({
    venue, spreadBps: 21, depth: { b10: 0, a10: 0, b50: 2, a50: 2, b100: 3, a100: 3 },
    partial: { b10: false, a10: false, b50: false, a50: false, b100: false, a100: false },
    cost1mBuyBps: 1, cost1mSellBps: 1, volShare1h: 0.1,
  });
  it('shows dashes for spread, Bid 10 and Ask 10, and a caption sentence about the bucketed book', () => {
    const panel = document.createElement('div');
    mountVenues(panel).setRows([q('hyperliquid_perp'), q('binance_perp')]);
    const rows = [...panel.querySelectorAll('tbody tr')] as HTMLTableRowElement[];
    const hl = rows.find(r => r.cells[0]!.textContent === 'Hyperliquid perp')!;
    expect([2, 3, 4].map(i => hl.cells[i]!.textContent)).toEqual(['—', '—', '—']);
    expect(hl.cells[5]!.textContent).not.toBe('—');
    const bin = rows.find(r => r.cells[0]!.textContent === 'Binance perp')!;
    expect(bin.cells[2]!.textContent).toBe('21.00');
    expect(panel.textContent).toContain('Hyperliquid\'s public book is bucketed');
  });
});

describe('B3: Notes grading copy', () => {
  const text = () => { const p = document.createElement('div'); renderNotes(p, null); return p.textContent!; };
  it('names the collecting wording and the direction of the t-test', () => {
    expect(text()).toContain('collecting n of 20');
    expect(text()).not.toContain('not enough data');
    expect(text()).toContain('a one-sided t-test on the held-out block mean differences, in the direction the discovery set found');
    expect(text()).not.toContain('all in the same direction');
  });
});

describe('B4: tablet portrait scrolls over the map', () => {
  it('uses pan-y at 800 px wide, the phone layout width', () => {
    const wide = window.innerWidth;
    (window as unknown as { innerWidth: number }).innerWidth = 800;
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 899px)' && window.innerWidth <= 899,
      addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    HTMLCanvasElement.prototype.getContext = (() => null) as never;
    try {
      const root = document.createElement('section');
      root.className = 'map';
      const canvas = document.createElement('canvas');
      root.append(canvas);
      document.body.append(root);
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
      new MapRenderer(canvas, 'live');
      expect(canvas.style.touchAction).toBe('pan-y');
    } finally { (window as unknown as { innerWidth: number }).innerWidth = wide; }
  });
});

describe('B7: the pace caption after a coin switch', () => {
  it('says Warming up while pace is null', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    store.set({ pace: { kind: 'pace', coin: 'BTC', ratio: 1.2, usualPerMin: 10, livePerMin: 12 } });
    store.setCoin('ETH');
    top.tick(Date.UTC(2026, 11, 7, 14, 10), null);
    expect(store.get().pace).toBeNull();
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('Warming up');
  });
});

describe('B8: the nearest list skips redraws while hidden or off the phone layout', () => {
  it('does not rebuild on desktop, and redraws when the phone query starts matching', () => {
    let matches = false;
    const listeners: Array<(e: { matches: boolean }) => void> = [];
    vi.stubGlobal('matchMedia', () => ({ get matches() { return matches; },
      addEventListener: (_: string, f: (e: { matches: boolean }) => void) => { listeners.push(f); }, removeEventListener() {} }));
    const store = createStore('BTC');
    const el = mountNearest(store);
    const list = el.querySelector('.nearest-list')!;
    const first = list.firstElementChild;
    store.set({ lastPx: 100, gradedLevels: [] });
    store.set({ lastPx: 101 });
    expect(list.firstElementChild).toBe(first);
    matches = true;
    for (const f of listeners) f({ matches: true });
    expect(list.firstElementChild).not.toBe(first);
    const second = list.firstElementChild;
    store.set({ lastPx: 102 });
    expect(list.firstElementChild).not.toBe(second);
  });
});

describe('R39: the demo ladder is fresh', () => {
  it('a ladder built from a synthetic column (fixed 6 Dec date) renders rows, not "Waiting for the book"', async () => {
    const { demoLadder } = await import('../src/dev/demoLadder');
    const { mountBookLadder } = await import('../src/ui/rail/bookLadder');
    const bins = 20, bid = new Array(bins).fill(0), ask = new Array(bins).fill(0);
    for (let i = 0; i < bins; i++) (i < 10 ? bid : ask)[i] = 50_000;
    const col = { t: Date.UTC(2026, 11, 6), p0: 99_900, bin: 10, bids: bid, asks: ask } as never;
    const store = createStore('BTC');
    const root = document.createElement('section');
    mountBookLadder(root, store);
    const ladder = demoLadder(col, 100_000, 'BTC', 'all');
    expect(Math.abs(Date.now() - ladder.t)).toBeLessThan(1000);
    store.set({ lastPx: 100_000, ladder });
    await new Promise(r => setTimeout(r, 500));
    expect(root.querySelectorAll('.lrow').length).toBeGreaterThan(0);
    expect(root.querySelector('.rail-wait')).toBeNull();
  });
});
