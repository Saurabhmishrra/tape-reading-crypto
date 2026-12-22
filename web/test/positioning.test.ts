// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VENUES } from '../src/config';
import { OI_SAMPLE_MS, OiHistory, oiSplit } from '../src/data/positioning';
import type { MarketEntry } from '../src/data/markets';
import type { DerivativeContext } from '../src/research/types';
import { buildOiSpec, mountPositioningPanes } from '../src/ui/panes/positioningPanes';
import { drawPane, type PaneSpec } from '../src/ui/panes/pane';
import { mountPaneStack } from '../src/ui/panes/stack';

const MIN = OI_SAMPLE_MS;
const STEP = 5 * MIN;
const T0 = 1796755800000;
const perps = VENUES.filter(v => v.kind === 'perp');
const contexts = (at: number, offset = 0): DerivativeContext[] => perps.map(({ id }, i) => ({
  venue: id, at, exchange: null, mark: 10, oiBase: i + 1 + offset, funding: 0, intervalHours: null,
}));

beforeEach(() => localStorage.clear());

describe('aggregate open interest', () => {
  it('separates a mark-only move and hides attribution across basket changes or legacy points', () => {
    const a = { t: T0, usd: 50000000, legs: { x: [1000, 50000] as [number, number] } };
    expect(oiSplit(a, { t: T0 + STEP, usd: 50500000, legs: { x: [1000, 50500] } }))
      .toEqual({ quantity: 0, price: 500000 });
    expect(oiSplit(a, { ...a, legs: { y: [1000, 50000] } })).toBeNull();
    expect(oiSplit(a, { ...a, legs: undefined })).toBeNull();
  });

  it('adds one-sided USD notional for all six perps and keeps the five-minute change', () => {
    const history = new OiHistory('BTC', undefined, T0);
    for (let i = 0; i <= 5; i++) history.observe(contexts(T0 + i * MIN, i), T0 + i * MIN);
    const spec = buildOiSpec(history.view());
    expect(spec.title).toBe('Open interest · 6/6 perps');
    expect(spec.bars).toEqual([{ t: T0 + STEP, v: 300 }]);
    expect(spec.hoverText!(null)).toBe('$510 · +$300 5m · Size +$300 · Mark +$0');
    expect(spec.barBand).toBeCloseTo(0.35);
    expect(spec.barTone).toBe('grey');
  });

  it('restores complete shared minutes without mixing contract sets, overwriting local history or bridging gaps', () => {
    const history = new OiHistory('BTC', undefined, T0 + 4 * MIN);
    const contracts = perps.map(v => v.id + ':BTC').sort().join(',');
    const points = [[T0, 90], [T0 + MIN, 100], [T0 + 3 * MIN, 105], [T0 + 4 * MIN, 205]];
    history.observe(contexts(T0 + 4 * MIN), T0 + 4 * MIN);
    history.mergeShared({ version: 2, coin: 'BTC', contracts: 'wrong', points }, 'BTC', T0 + 4 * MIN);
    expect(history.view().history).toHaveLength(1);
    history.mergeShared({ version: 2, coin: 'BTC', contracts, points }, 'BTC', T0 + 4 * MIN);
    expect(history.view().history.map(p => p.usd)).toEqual([90, 100, 105, 210]);
    const spec = buildOiSpec(history.view());
    expect(spec.series[0]!.points).toContain(null);
    expect(spec.hoverText!(T0 + 2 * MIN)).toBe('');
    expect(spec.bars).toEqual([]);
  });

  it('does not join history recorded with Hyperliquid counted twice', () => {
    const contracts = perps.map(v => v.id + ':BTC');
    const old = `tape:oi:v1:BTC:${contracts.join(',')}`;
    localStorage.setItem(old, JSON.stringify([{ t: T0, usd: 900 }]));
    const history = new OiHistory('BTC', undefined, T0 + 2 * MIN);
    history.mergeShared({ version: 1, coin: 'BTC', contracts: [...contracts].sort().join(','), points: [[T0 + MIN, 900]] }, 'BTC', T0 + 2 * MIN);
    history.observe(contexts(T0 + 2 * MIN), T0 + 2 * MIN);
    expect(history.view().history.map(p => p.usd)).toEqual([210]);
    expect(localStorage.getItem(old)).toBeNull(); // the page's storage is small: an unreadable day must not stay in it
  });

  it('shows a partial total during an outage and leaves a chart gap without a false change', () => {
    const history = new OiHistory('BTC', undefined, T0);
    history.observe(contexts(T0), T0);
    history.observe(contexts(T0 + MIN).slice(1), T0 + MIN);
    const partial = buildOiSpec(history.view());
    expect(partial.title).toBe('Open interest · 5/6 perps');
    expect(partial.note).toBe('Partial OI $200');
    expect(partial.hint).toContain('Binance perp');
    expect(partial.series[0]!.points).toEqual([{ t: T0, v: 210 }, null]);
    for (let i = 2; i <= 5; i++) history.observe(contexts(T0 + i * MIN, i), T0 + i * MIN);
    const recovered = buildOiSpec(history.view());
    expect(recovered.series[0]!.points).toContain(null);
    expect(recovered.bars).toEqual([]);
    expect(recovered.hoverText!(null)).toBe('$510');
    expect(recovered.hoverText!(T0 + MIN)).toBe('');
  });

  it('counts listed perps only, rejects stale samples, and restores history without a stale live total', () => {
    const wire = { wire: 'BTC', units: 1, scale: 1, linear: true };
    const market: MarketEntry = {
      coin: 'BTC', oi_usd: 0, oi: {}, price: 10,
      feeds: { binance_perp: wire, bitget_perp: wire, binance_spot: wire },
    };
    const history = new OiHistory('BTC', market, T0);
    history.observe(contexts(T0), T0);
    expect(buildOiSpec(history.view()).title).toBe('Open interest · 2/2 perps');
    expect(history.view().latest?.usd).toBe(50);
    const reloaded = new OiHistory('BTC', market, T0 + MIN);
    expect(reloaded.view().history).toEqual(history.view().history);
    expect(reloaded.view().latest).toBeNull();
    reloaded.observe(contexts(T0), T0 + 4 * MIN);
    expect(buildOiSpec(reloaded.view()).title).toBe('Open interest · 0/2 perps');
    expect(new OiHistory('ETH', undefined, T0 + MIN).view().history).toEqual([]);
  });
});

describe('reference line', () => {
  const spec = (vs: number[]): PaneSpec => ({
    title: 'x', format: v => String(v), ref: .5,
    series: [{ snapshot: true, points: vs.map((v, i) => ({ t: T0 + i * STEP, v })) }],
  });
  it('is drawn only inside the scale, which fits the data with padding', () => {
    const calls: number[] = [];
    drawPane(fakeSlot(calls), view(), spec([.6, .71]), null);
    expect(refDrawn(calls)).toBe(false);
    const calls2: number[] = [];
    drawPane(fakeSlot(calls2), view(), spec([.45, .55]), null);
    expect(refDrawn(calls2)).toBe(true);
  });
});

function view() { return { t0: T0, t1: T0 + 2 * STEP, plotLeft: 0, plotWidth: 400 } as never; }
/** A slot whose canvas records the y of every horizontal rule stroked in the rule2 colour. */
function fakeSlot(log: number[]) {
  const el = document.createElement('section');
  el.getBoundingClientRect = () => ({ width: 460, height: 140, left: 0, top: 0, right: 460, bottom: 140, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const canvas = document.createElement('canvas');
  let colour = '';
  let pending: number | null = null;
  const g: any = new Proxy({}, {
    get: (_t, k) => {
      if (k === 'measureText') return () => ({ width: 10 });
      if (k === 'moveTo') return (_x: number, y: number) => { pending = y; };
      if (k === 'stroke') return () => { if (colour === '#2A2F36' && pending !== null) log.push(pending); };
      return () => {};
    },
    set: (_t, k, v) => { if (k === 'strokeStyle') colour = String(v); return true; },
  });
  canvas.getContext = (() => g) as never;
  const title = document.createElement('div');
  el.append(canvas, title);
  return { el, canvas, title };
}
const refDrawn = (log: number[]) => log.length > 0;

describe('positioning panes wiring', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; run.forEach(cb => cb()); };
  beforeEach(() => {
    frames = [];
    vi.useFakeTimers();
    vi.setSystemTime(T0 + MIN);
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount(demo: boolean) {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    const stack = mountPaneStack(cell, 2);
    const panes = mountPositioningPanes(stack, { demo });
    window.dispatchEvent(new CustomEvent('map:view', { detail: view() }));
    flush();
    return { stack, panes };
  }

  it('demo ignores incoming snapshots', () => {
    const { stack, panes } = mount(true);
    panes.setCoin('BTC');
    panes.update('BTC', contexts(T0 + MIN));
    flush();
    expect(stack.slots[1]!.title.textContent).toContain('No data in demo');
  });

  it('uses the worker snapshots for the active market', () => {
    const { stack, panes } = mount(false);
    panes.setCoin('BTC');
    panes.update('BTC', contexts(T0 + MIN));
    flush();
    expect(stack.slots[1]!.title.textContent).toMatch(/6\/6 perps · history since \d{2}:\d{2} IST \$210/);
    panes.setCoin('ETH');
    panes.update('BTC', contexts(T0 + MIN));
    flush();
    expect(stack.slots[1]!.title.textContent).toContain('0/6 perps');
  });
});
