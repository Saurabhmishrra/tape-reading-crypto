// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchPositioning, parseBinanceOiHist, parseBybitOi, PositioningPoller, sumOi,
  type PositioningData,
} from '../src/data/positioning';
import { buildOiSpec, mountPositioningPanes } from '../src/ui/panes/positioningPanes';
import { drawPane, type PaneSpec } from '../src/ui/panes/pane';
import { mountPaneStack } from '../src/ui/panes/stack';

const fx = (name: string) => JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/positioning', `${name}.json`), 'utf8'));
const STEP = 300_000;
const T0 = 1796755800000;

describe('parsers', () => {
  it('Binance open interest: USD value parsed, times ascending', () => {
    const p = parseBinanceOiHist(fx('binance-oi'));
    expect(p.map(x => x.t)).toEqual([T0, T0 + STEP, T0 + 2 * STEP]);
    expect(p[0]!.usd).toBeCloseTo(5256270423.3669, 3);
  });
  it('Bybit open interest: one side in coins times the price at that time, ascending (newest first on the wire)', () => {
    const p = parseBybitOi(fx('bybit-oi'), t => (t === T0 ? 100 : 200));
    expect(p.map(x => x.t)).toEqual([T0, T0 + STEP, T0 + 2 * STEP]);
    expect(p[0]!.usd).toBeCloseTo(34201.458 * 100, 3);
    expect(p[2]!.usd).toBeCloseTo(34231.793 * 200, 3);
  });
  it('Bybit open interest falls back to half of openInterest, and drops points with no price', () => {
    const j = { retCode: 0, result: { list: [{ openInterest: '100', timestamp: '2000' }, { openInterest: '60', timestamp: '1000' }] } };
    expect(parseBybitOi(j, t => (t === 1000 ? 10 : null))).toEqual([{ t: 1000, usd: 300 }]);
  });
});

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
const status = (s: number) => Promise.resolve({ ok: false, status: s, json: () => Promise.resolve({}) } as Response);
const routes = (over: Record<string, () => Promise<Response>> = {}) => vi.fn((input: RequestInfo | URL) => {
  const url = String(input);
  for (const [k, f] of Object.entries(over)) if (url.includes(k)) return f();
  if (url.includes('openInterestHist')) return ok(fx('binance-oi'));
  if (url.includes('open-interest')) return ok(fx('bybit-oi'));
  return status(404);
});
const asFetch = (f: ReturnType<typeof routes>) => f as unknown as typeof fetch;
/** Routes that answer the 8 h window with a full 96-point history (the fixtures hold 3 points). */
const fullRoutes = () => {
  const grow = (rows: any[]) => Array.from({ length: 96 }, (_, i) => ({ ...rows[i % rows.length], timestamp: String(T0 + (i - 93) * STEP) }));
  const wrap = (rows: any[]) => ({ retCode: 0, result: { list: grow(rows).reverse() } });
  return routes({
    openInterestHist: () => ok(grow(fx('binance-oi'))),
    'open-interest': () => ok(wrap(fx('bybit-oi').result.list)),
  });
};

describe('fetchPositioning', () => {
  it('uses the exact endpoints and Bybit OI uses Binance implied price', async () => {
    const f = routes();
    const d = await fetchPositioning('BTC', T0, T0 + 8 * 3600_000, asFetch(f));
    const urls = f.mock.calls.map(c => String(c[0]));
    expect(urls).toContain('https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit=96');
    expect(urls).toContain('https://api.bybit.com/v5/market/open-interest?category=linear&symbol=BTCUSDT&intervalTime=5min&limit=96');
    expect(urls).toHaveLength(2); // no long/short ratio requests any more
    expect(urls.some(u => /LongShort|account-ratio/.test(u))).toBe(false);
    const bin = fx('binance-oi')[0];
    const price = Number(bin.sumOpenInterestValue) / Number(bin.sumOpenInterest);
    expect((d.oi.bybit as { usd: number }[])[0]!.usd).toBeCloseTo(34201.458 * price, 2);
  });
  it('uses the candle close when Binance did not answer, and drops the point with neither', async () => {
    const f = routes({ openInterestHist: () => status(451) });
    const d = await fetchPositioning('BTC', T0, T0 + 900_000, asFetch(f), t => (t === T0 ? 50_000 : null));
    expect(d.oi.binance).toBe('unreachable');
    expect(d.oi.bybit).toEqual([{ t: T0, usd: 34201.458 * 50_000 }]);
  });
  it('Binance failing (reject or 451) keeps Bybit; neither throws', async () => {
    for (const fail of [() => Promise.reject(new Error('net')), () => status(451)]) {
      const f = routes({ openInterestHist: fail });
      const d = await fetchPositioning('BTC', T0, T0 + 900_000, asFetch(f), () => 50_000);
      expect(d.oi.binance).toBe('unreachable');
      expect(Array.isArray(d.oi.bybit)).toBe(true);
      const spec = buildOiSpec(d);
      expect(spec.note).toContain('Binance unreachable');
      expect(spec.series[0]!.points.length).toBe(3);
    }
  });
  it('Bybit failing keeps Binance and says Bybit unreachable (non-zero retCode, 403, reject)', async () => {
    const fails = [() => ok({ retCode: 10006, retMsg: 'rate' }), () => status(403), () => Promise.reject(new Error('x'))];
    for (const fail of fails) {
      const d = await fetchPositioning('BTC', T0, T0 + 900_000, asFetch(routes({ 'open-interest': fail })));
      expect(d.oi.bybit).toBe('unreachable');
      expect(buildOiSpec(d).note).toContain('Bybit unreachable');
      expect(buildOiSpec(d).series[0]!.points.length).toBe(3);
    }
  });
  it('a coin neither venue lists shows "Not listed on Binance or Bybit"', async () => {
    const f = routes({
      openInterestHist: () => ok([]),
      'open-interest': () => ok(fx('bybit-unlisted')),
    });
    const d = await fetchPositioning('ZZZ', T0, T0 + 900_000, asFetch(f));
    expect(d.oi).toEqual({ binance: 'unlisted', bybit: 'unlisted' });
    expect(buildOiSpec(d).note).toBe('Not listed on Binance or Bybit');
  });
  it('times out a hanging request after 8 s', async () => {
    vi.useFakeTimers();
    try {
      const hang = (_u: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
      const p = fetchPositioning('BTC', T0, T0 + 900_000, hang as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(16_200); // Bybit open interest waits for Binance's, so two timeouts in a row
      const d = await p;
      expect(d.oi.binance).toBe('unreachable');
      expect(d.oi.bybit).toBe('unreachable');
    } finally { vi.useRealTimers(); }
  });
});

const pts = (...u: number[]) => u.map((usd, i) => ({ t: T0 + i * STEP, usd }));
const data = (over: Partial<PositioningData['oi']> = {}): PositioningData => ({
  oi: { binance: pts(100, 110, 105), bybit: pts(50, 55, 60), ...over },
});

describe('open interest pane', () => {
  it('sums Binance and Bybit USD; the 5-minute change bars are the differences; line on top, bars below', () => {
    const spec = buildOiSpec(data());
    expect(spec.title).toBe('Open interest · Binance + Bybit');
    expect(spec.series[0]!.points).toEqual([{ t: T0, v: 150 }, { t: T0 + STEP, v: 165 }, { t: T0 + 2 * STEP, v: 165 }]);
    expect(spec.bars).toEqual([{ t: T0 + STEP, v: 15 }, { t: T0 + 2 * STEP, v: 0 }]);
    expect(spec.barBand).toBeCloseTo(0.35);
    expect(spec.barTone).toBe('grey');
    expect(spec.note).toBeUndefined();
  });
  it('carries a missing point forward one step at most, otherwise drops the timestamp', () => {
    const b = [{ t: T0, usd: 100 }, { t: T0 + 2 * STEP, usd: 120 }, { t: T0 + 3 * STEP, usd: 130 }, { t: T0 + 5 * STEP, usd: 150 }];
    const y = pts(10, 10, 10, 10, 10, 10);
    const s = sumOi({ binance: b, bybit: y });
    // binance lacks T0+1 (carry 100), T0+4 (carry 130); T0+5 present
    expect(s.map(p => p.usd)).toEqual([110, 110, 130, 140, 140, 160]);
    const dropped = sumOi({ binance: [b[0]!, b[3]!], bybit: y });
    expect(dropped.map(p => p.t)).toEqual([T0, T0 + STEP, T0 + 5 * STEP]);
  });
  it('requires two observed endpoints five minutes apart for each delta and its hover label', () => {
    const rows = [{ t: T0, usd: 100 }, { t: T0 + STEP * 6, usd: 150 }, { t: T0 + STEP * 7, usd: 155 }];
    const spec = buildOiSpec({ ...data(), oi: { binance: rows, bybit: 'unreachable' } });
    expect(spec.bars).toEqual([{ t: T0 + STEP * 7, v: 5 }]);
    expect(spec.hoverText!(T0 + STEP * 6)).toBe('$150');
    expect(spec.hoverText!(null)).toContain('+$5 5m');
    const sparse = buildOiSpec({ ...data(), oi: { binance: pts(10, 11, 12), bybit: [rows[0]!, { t: T0 + STEP * 2, usd: 110 }] } });
    expect(sparse.bars).toEqual([]);
  });
  it('one venue alone is plotted as is', () => {
    expect(sumOi({ binance: pts(1, 2), bybit: 'unreachable' })).toEqual(pts(1, 2));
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

describe('poller', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0 + 3 * STEP); });
  afterEach(() => vi.useRealTimers());

  it('loads history, refetches every 60 s with limit 3, merges by timestamp, and stops', async () => {
    const f = fullRoutes();
    const seen: PositioningData[] = [];
    const p = new PositioningPoller('BTC', d => seen.push(d), asFetch(f));
    p.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(seen.length).toBe(1);
    expect(f.mock.calls.some(c => String(c[0]).includes('limit=96'))).toBe(true);
    const before = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.mock.calls.length).toBeGreaterThan(before);
    expect(f.mock.calls.slice(before).every(c => String(c[0]).includes('limit=3'))).toBe(true);
    expect(seen.length).toBe(2);
    expect((seen[1]!.oi.binance as unknown[]).length).toBe(96); // same timestamps merged, not duplicated
    p.stop();
    const after = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(f.mock.calls.length).toBe(after);
    expect(seen.length).toBe(2);
  });
  it('a failed history fetch is asked for again until a real history arrives', async () => {
    let down = true;
    const inner = fullRoutes();
    const f = vi.fn((u: RequestInfo | URL) => (down ? Promise.reject(new Error('net')) : inner(u)));
    const seen: PositioningData[] = [];
    const p = new PositioningPoller('BTC', d => seen.push(d), asFetch(f as never));
    p.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(seen[0]!.oi.binance).toBe('unreachable');
    // still down at the next refresh: the note stays and the request still asks for the history
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.at(-1)!.oi.binance).toBe('unreachable');
    expect(f.mock.calls.slice(-2).every(c => String(c[0]).includes('limit=96'))).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.mock.calls.slice(-2).every(c => String(c[0]).includes('limit=96'))).toBe(true);
    const d = seen.at(-1)!;
    expect((d.oi.binance as unknown[]).length).toBe(96);
    // history is complete now: back to the small refresh
    const before = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.mock.calls.slice(before).every(c => String(c[0]).includes('limit=3'))).toBe(true);
    p.stop();
  });
  it('a series holding well under the history is asked for again too, but an unlisted coin is not', async () => {
    const f = routes({ 'open-interest': () => ok({ retCode: 10001 }) });
    const p = new PositioningPoller('BTC', () => {}, asFetch(f));
    p.start();
    await vi.advanceTimersByTimeAsync(10);
    const before = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    // Binance gave 3 of 96 points: still short, so the window stays 8 h
    expect(f.mock.calls.slice(before).some(c => String(c[0]).includes('openInterestHist') && String(c[0]).includes('limit=96'))).toBe(true);
    p.stop();
  });
  it('a result that lands after stop is dropped', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(r => { release = r; });
    const f = vi.fn(async (u: RequestInfo | URL) => { await gate; return routes()(u); });
    const seen: PositioningData[] = [];
    const p = new PositioningPoller('BTC', d => seen.push(d), asFetch(f as never));
    p.start();
    p.stop();
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(seen.length).toBe(0);
  });
});

describe('positioning panes wiring', () => {
  let phone = false;
  let phoneCb: (() => void) | null = null;
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; run.forEach(cb => cb()); };
  beforeEach(() => {
    phone = false; phoneCb = null;
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ get matches() { return phone; }, addEventListener: (_: string, cb: () => void) => { phoneCb = cb; }, removeEventListener() {} }));
    const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount(demo: boolean, f: ReturnType<typeof routes>) {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    const stack = mountPaneStack(cell, 2);
    const panes = mountPositioningPanes(stack, { demo, fetchFn: asFetch(f) });
    window.dispatchEvent(new CustomEvent('map:view', { detail: { t0: T0, t1: T0 + 2 * STEP, plotLeft: 0, plotWidth: 900 } }));
    flush();
    return { stack, panes };
  }

  it('demo mode fetches nothing and the title says no data', () => {
    const f = routes();
    const { stack, panes } = mount(true, f);
    panes.setCoin('BTC');
    flush();
    expect(f).not.toHaveBeenCalled();
    expect(stack.slots[1]!.title.textContent).toContain('No data in demo');
  });
  it('phone: no poller while slot 1 does not exist; starts when they appear and stops when they go', async () => {
    phone = true;
    const f = routes();
    const { stack, panes } = mount(false, f);
    panes.setCoin('BTC');
    await new Promise(r => setTimeout(r, 20));
    expect(stack.slots.length).toBe(1);
    expect(f).not.toHaveBeenCalled();
    phone = false; phoneCb!();
    await new Promise(r => setTimeout(r, 50));
    expect(stack.slots.length).toBe(2);
    expect(f).toHaveBeenCalled();
    flush();
    expect(stack.slots[1]!.title.textContent).toContain('Open interest');
    phone = true; phoneCb!();
    const n = f.mock.calls.length;
    await new Promise(r => setTimeout(r, 50));
    expect(f.mock.calls.length).toBe(n);
  });
});
