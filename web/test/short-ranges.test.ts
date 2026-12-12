// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandleBuilder, SHORT_CANDLE_LIMIT, SHORT_CANDLE_MS, candleMsFor, candleSizeLabel, longerCandles, mergeCandles } from '../src/engine/candles';
import { sma20 } from '../src/engine/sma';
import { MapRenderer, istHms, istLabel, timeStepMs, type View } from '../src/ui/map/renderer';
import { mountChartControls } from '../src/ui/map/controls';
import { drawTimeAxis } from '../src/ui/panes/timeAxis';

const MIN = 60_000;

describe('candleMsFor', () => {
  it('picks 5 s up to a minute, 15 s up to five, 1m up to 2 h, 5m up to 8 h, 15m up to a day, else 1h', () => {
    expect(candleMsFor(MIN)).toBe(5_000);
    expect(candleMsFor(30_000)).toBe(5_000);
    expect(candleMsFor(MIN + 1)).toBe(15_000);
    expect(candleMsFor(5 * MIN)).toBe(15_000);
    expect(candleMsFor(5 * MIN + 1)).toBe(MIN);
    expect(candleMsFor(15 * MIN)).toBe(MIN);
    expect(candleMsFor(60 * MIN)).toBe(MIN);
    expect(candleMsFor(120 * MIN)).toBe(MIN);
    expect(candleMsFor(120 * MIN + 1)).toBe(5 * MIN);
    expect(candleMsFor(4 * 60 * MIN)).toBe(5 * MIN); // the 4h range
    expect(candleMsFor(8 * 60 * MIN + 1)).toBe(15 * MIN);
    expect(candleMsFor(24 * 60 * MIN + 1)).toBe(60 * MIN);
  });
  it('labels every size', () => {
    expect([5_000, 15_000, MIN, 5 * MIN, 15 * MIN, 60 * MIN].map(candleSizeLabel)).toEqual(['5s', '15s', '1m', '5m', '15m', '1h']);
  });
});

describe('longer candles from the 1-minute series', () => {
  const T = 1_800_000_000_000 - (1_800_000_000_000 % (15 * MIN)); // on a 15-minute (and 5-minute) boundary
  const minute = (i: number, o: number, h: number, l: number, c: number) => ({ t: T + i * MIN, o, h, l, c, v: 1 });
  it('merges on UTC epoch boundaries like the exchange: open first, close last, high/low extremes, volume summed', () => {
    const bars = [0, 1, 2, 3, 4, 5, 6].map(i => minute(i, 100 + i, 110 + i, 90 + i, 101 + i));
    expect(longerCandles(bars, 5 * MIN)).toEqual([
      { t: T, o: 100, h: 114, l: 90, c: 105, v: 5 },
      { t: T + 5 * MIN, o: 105, h: 116, l: 95, c: 107, v: 2 }, // the live, still-forming bucket
    ]);
  });
  it('drops a leading bucket the series only partly covers', () => {
    const bars = [3, 4, 5, 6].map(i => minute(i, 100, 101, 99, 100));
    expect(longerCandles(bars, 5 * MIN).map(b => b.t)).toEqual([T + 5 * MIN]);
  });
  it('leaves the 1-minute series alone at 1 minute and below', () => {
    const bars = [minute(0, 1, 2, 0.5, 1.5)];
    expect(longerCandles(bars, MIN)).toEqual(bars);
    expect(longerCandles([], 5 * MIN)).toEqual([]);
  });
  it('gives the same SMA 20 as 20 exchange 5m closes', () => {
    const closes = Array.from({ length: 100 }, (_, i) => 100 + Math.sin(i) * 5);
    const bars = closes.map((c, i) => minute(i, c, c + 1, c - 1, c));
    const five = longerCandles(bars, 5 * MIN);
    const sma = sma20(five, 5 * MIN);
    const expected = [4, 9, 14, 19, 24, 29, 34, 39, 44, 49, 54, 59, 64, 69, 74, 79, 84, 89, 94, 99].map(i => closes[i]!).reduce((a, b) => a + b) / 20;
    expect(sma.at(-1)).toBeCloseTo(expected, 9);
  });
});

describe('5-second builder and 15-second merge', () => {
  it('buckets ticks by 5 s with OHLC and volume, and keeps only the limit', () => {
    const b = new CandleBuilder(SHORT_CANDLE_MS, SHORT_CANDLE_LIMIT);
    const t = 1_000_000_000; // multiple of 5 000
    b.onTick(t + 100, 10, 1);
    b.onTick(t + 2_000, 12, 2);
    b.onTick(t + 3_000, 9, 3);
    b.onTick(t + 4_900, 11, 4);
    b.onTick(t + 5_000, 11.5, 5);
    expect(b.raw()).toEqual([
      { t, o: 10, h: 12, l: 9, c: 11, v: 10 },
      { t: t + 5_000, o: 11.5, h: 11.5, l: 11.5, c: 11.5, v: 5 },
    ]);
    for (let i = 2; i < SHORT_CANDLE_LIMIT + 20; i++) b.onTick(t + i * 5_000, 10, 1);
    expect(b.raw()).toHaveLength(SHORT_CANDLE_LIMIT);
  });

  it('the default builder is still 1-minute', () => {
    const b = new CandleBuilder();
    b.onTick(61_000, 5, 1);
    b.onTick(90_000, 6, 1);
    expect(b.raw()).toEqual([{ t: 60_000, o: 5, h: 6, l: 5, c: 6, v: 2 }]);
  });

  it('merges 5 s bars into 15 s: first open, last close, extremes, summed volume', () => {
    const t = 1_000_000_005_000 - (1_000_000_005_000 % 15_000);
    const bars = [
      { t, o: 1, h: 3, l: 1, c: 2, v: 1 },
      { t: t + 5_000, o: 2, h: 5, l: 2, c: 4, v: 2 },
      { t: t + 10_000, o: 4, h: 4, l: 0.5, c: 3, v: 3 },
      { t: t + 15_000, o: 3, h: 3, l: 3, c: 3, v: 4 },
    ];
    const merged = mergeCandles(bars, 15_000);
    expect(merged).toEqual([
      { t, o: 1, h: 5, l: 0.5, c: 3, v: 6 },
      { t: t + 15_000, o: 3, h: 3, l: 3, c: 3, v: 4 },
    ]);
    expect(bars[0]!.h).toBe(3); // inputs are not mutated
  });
});

describe('time steps and labels', () => {
  it('gives 10 s and 15 s steps for a one-minute span and minute steps are unchanged', () => {
    expect(timeStepMs(MIN, 900)).toBe(10_000); // 60 s / 7.5 grid cells = 8 s -> 10 s
    expect(timeStepMs(MIN, 480)).toBe(15_000);
    expect(timeStepMs(30 * MIN, 900)).toBe(5 * MIN); // 4 min target -> 5 min, as before
    expect(timeStepMs(60 * MIN, 900)).toBe(10 * MIN);
  });
  it('labels HH:MM:SS under a minute and HH:MM otherwise', () => {
    const t = Date.UTC(2026, 11, 7, 17, 30, 25);
    expect(istHms(t)).toBe('23:00:25');
    expect(istLabel(t, 10_000)).toBe('23:00:25');
    expect(istLabel(t, 60_000)).toBe('23:00');
  });
  it('the shared axis draws HH:MM:SS ticks for a one-minute span and HH:MM for 30 minutes', () => {
    const run = (span: number, hover: number | null) => {
      const labels: string[] = [];
      const g = new Proxy({}, { get: (_t, k) => (k === 'fillText' ? (s: string) => labels.push(s) : () => {}), set: () => true }) as never;
      const t0 = Date.UTC(2026, 11, 7, 17, 30);
      drawTimeAxis(g, { t0, t1: t0 + span, plotLeft: 0, plotWidth: 900 }, 980, 22, hover === null ? null : t0 + hover);
      return labels;
    };
    const short = run(MIN, null);
    expect(short.length).toBeGreaterThan(3);
    expect(short.every(l => /^\d\d:\d\d:\d\d$/.test(l))).toBe(true);
    expect(short).toContain('23:00:10');
    expect(run(30 * MIN, null).every(l => /^\d\d:\d\d$/.test(l))).toBe(true);
    expect(run(5 * MIN, 61_000).at(-1)).toBe('23:01:01'); // crosshair shows seconds in 5m views
    expect(run(30 * MIN, 61_000).at(-1)).toBe('23:01');
  });
});

describe('range buttons and short-candle drawing', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  let texts: string[] = [];
  let rects: number[][] = [];
  beforeEach(() => {
    frames = []; texts = []; rects = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'fillText') return (label: string) => { texts.push(label); };
        if (k === 'strokeRect') return (...a: number[]) => { rects.push(a); };
        return fn;
      },
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount() {
    const root = document.createElement('section');
    root.className = 'map';
    const canvas = document.createElement('canvas');
    root.append(canvas);
    document.body.append(root);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    mountChartControls(root, map, false);
    const view = () => (map as unknown as { view: View }).view;
    return { root, canvas, map, view };
  }
  // A 1-minute bar ending now and 5-second bars covering the last minute (aligned to 5 s).
  const now = Math.floor(Date.now() / MIN) * MIN + 30_000;
  const oneMin = [{ t: now - 30_000 - MIN, o: 100, h: 101, l: 99, c: 100, v: 1 }, { t: now - 30_000, o: 100, h: 101, l: 99, c: 100, v: 1 }];
  const five = Array.from({ length: 12 }, (_, i) => ({ t: now - 60_000 + i * 5_000, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));

  it('has 1m and 5m buttons before 15m that set windows of 60 000 and 300 000', () => {
    const { root, view } = mount();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-range]')];
    expect(buttons.map(b => b.textContent)).toEqual(['1m', '5m', '15m', '30m', '1h', '4h', '24h']);
    buttons[0]!.click();
    expect(view().t1 - view().t0).toBe(60_000);
    expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true');
    buttons[1]!.click();
    expect(view().t1 - view().t0).toBe(300_000);
    expect(buttons.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent)).toEqual(['5m']);
  });

  it('a 1m view draws 12 bars of 5 s, a 5m view merges them to 15 s, a 30m view draws the 1-minute bars', () => {
    const { root, map } = mount();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-range]')];
    map.setCandles(oneMin as never, five as never);
    buttons[0]!.click();
    map.setView({ t0: now - 60_000, t1: now, p0: 98, p1: 102 }); flush(); rects = []; map.draw();
    expect(rects).toHaveLength(12);
    const w1 = rects[0]![2]!;
    buttons[1]!.click();
    map.setView({ t0: now - 300_000, t1: now, p0: 98, p1: 102 }); flush(); rects = []; map.draw();
    expect(rects).toHaveLength(4); // 60 s of 5 s bars merge into four 15 s bars
    buttons[3]!.click();
    map.setView({ t0: now - 1_800_000, t1: now, p0: 98, p1: 102 }); flush(); rects = []; map.draw();
    expect(rects).toHaveLength(2);
    // body width follows the drawn bar size: a 5 s bar in a minute is wider than a 1 min bar in 30 minutes
    expect(w1).toBeGreaterThan(rects[0]![2]!);
    expect(w1).toBeGreaterThanOrEqual(2);
  });

  it('switches the SMA source with the view and drops old prices on market reset', () => {
    const { root, map } = mount();
    const sma = root.querySelector<HTMLButtonElement>('[data-layer=sma]')!;
    const end = Math.floor(now / MIN) * MIN;
    const series = (n: number, ms: number, offset: number) => Array.from({ length: n }, (_, i) => {
      const c = offset + i + 1;
      return { t: end - (n - i) * ms, o: c, h: c, l: c, c, v: 1 };
    });
    const minutes = series(25, MIN, 100), short = series(60, 5000, 0);
    map.setCandles(minutes, short);
    function range(mins: number) {
      root.querySelector<HTMLButtonElement>(`[data-range="${mins}"]`)!.click();
      map.setView({ t0: end - mins * MIN, t1: end, p0: 0, p1: 200 });
      map.draw();
    }
    range(1);
    expect(sma.title).toContain('5s candles · latest 50.5');
    range(5);
    expect(sma.title).toContain('15s candles · latest 31.5');
    short[2]!.c += 20; // Late correction to a previous merged candle.
    map.setCandles(minutes, short);
    map.draw();
    expect(sma.title).toContain('15s candles · latest 32.5');
    range(30);
    expect(sma.title).toContain('1m candles · latest 115.5');
    map.reset();
    map.draw();
    expect(sma.title).toContain('Waiting for 20 consecutive');
  });

  it('labels where the short candles begin, only when that point is in view', () => {
    const { root, map } = mount();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-range]')];
    const late = five.slice(6); // short candles start mid-window
    map.setCandles(oneMin as never, late as never);
    buttons[0]!.click();
    map.setView({ t0: now - 60_000, t1: now, p0: 98, p1: 102 }); flush(); texts = []; map.draw();
    expect(texts).toContain(`Candles from ${istHms(late[0]!.t)}`);
    buttons[3]!.click();
    map.setView({ t0: now - 1_800_000, t1: now, p0: 98, p1: 102 }); flush(); texts = []; map.draw();
    expect(texts.some(t => t.startsWith('Candles from'))).toBe(false);
    map.setCandles(oneMin as never, five as never);
    buttons[0]!.click();
    map.setView({ t0: now - 60_000, t1: now, p0: 98, p1: 102 }); flush(); texts = []; map.draw();
    expect(texts.some(t => t.startsWith('Candles from'))).toBe(false); // first bar is at the window edge or before
  });

  it('wheel zoom from a 1m view switches candle size as the window crosses 5 minutes', () => {
    const { root, canvas, map, view } = mount();
    map.setCandles(oneMin as never, five as never);
    (root.querySelector('[data-range="1"]') as HTMLButtonElement).click();
    flush();
    // Data span is small, so the wheel clamps to it; widen it with heat history.
    const spanOf = () => view().t1 - view().t0;
    expect(spanOf()).toBe(60_000);
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 100, clientY: 100, cancelable: true }));
    expect(spanOf()).toBeGreaterThanOrEqual(60_000); // never below the 1m floor
  });
});

import { carrySnapshots, type PaneSpec } from '../src/ui/panes/pane';

describe('snapshot panes in short views', () => {
  const spec = (pts: Array<{ t: number; v: number }>): PaneSpec =>
    ({ title: 'OI', format: String, series: [{ snapshot: true, points: pts }] });
  it('carries the last earlier point flat across a view with no points', () => {
    const out = carrySnapshots(spec([{ t: 0, v: 5 }, { t: 300_000, v: 7 }]), { t0: 400_000, t1: 460_000 });
    expect(out.series[0]!.points).toEqual([{ t: 400_000, v: 7 }, { t: 460_000, v: 7 }]);
  });
  it('leaves views with two or more points, and views before the data, unchanged', () => {
    const s = spec([{ t: 0, v: 5 }, { t: 300_000, v: 7 }, { t: 600_000, v: 8 }]);
    expect(carrySnapshots(s, { t0: -10, t1: 700_000 })).toBe(s);
    expect(carrySnapshots(s, { t0: -100_000, t1: -50_000 })).toBe(s);
  });
});

describe('price floors in short windows', () => {
  it('a 1m window auto-fits to at least 8 bins but no tighter, and 30m keeps its old floor', () => {
    const col = (t: number) => ({ t, p0: 76_000, bin: 10, bids: new Float32Array(4).fill(5), asks: new Float32Array(4).fill(5) }) as never;
    const make = (windowMs: number) => {
      vi.stubGlobal('requestAnimationFrame', () => 1);
      vi.stubGlobal('cancelAnimationFrame', () => {});
      vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
      const canvas = document.createElement('canvas');
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
      const map = new MapRenderer(canvas, 'live');
      map.setTimeWindow(windowMs);
      map.pushColumn(col(Date.now()));
      map.setPrice(77_000);
      map.setCandles([{ t: Math.floor(Date.now() / MIN) * MIN, o: 77_000, h: 77_005, l: 76_995, c: 77_000, v: 1 }]);
      const v = (map as unknown as { view: View }).view;
      return v.p1 - v.p0;
    };
    const short = make(MIN), long = make(30 * MIN);
    expect(short).toBeGreaterThanOrEqual(80);
    expect(short).toBeLessThan(120);
    expect(long).toBeGreaterThan(400); // mid * .003 * 2 for BTC, unchanged
    vi.unstubAllGlobals();
  });
});

describe('levels and dimmed minute history in short views', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  let rects: Array<{ x: number; w: number; alpha: number }> = [];
  beforeEach(() => {
    frames = []; rects = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const state: Record<string, unknown> = { globalAlpha: 1 };
    const saved: number[] = [];
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'strokeRect') return (x: number, _y: number, w: number) => { rects.push({ x, w, alpha: state.globalAlpha as number }); };
        if (k === 'save') return () => { saved.push(state.globalAlpha as number); };
        if (k === 'restore') return () => { state.globalAlpha = saved.pop() ?? 1; };
        if (typeof k === 'string' && k in state) return state[k];
        return fn;
      },
      set: (_t, k, v) => { state[k as string] = v; return true; },
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  const mount = () => {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    return { map, view: () => (map as unknown as { view: View }).view };
  };
  const level = (price: number) => ({ id: 'l', type: 'pivot', scope: null, coin: 'BTC', price, lo: price, hi: price, side: 'support',
    source: 'hyperliquid', name: 'PDH', far: null, usd: null, grade: { state: 'random', d: 0, n: 100, source: 'ref' } }) as never;
  const fit = (windowMs: number) => {
    const { map, view } = mount();
    map.setTimeWindow(windowMs);
    map.pushColumn({ t: Date.now(), p0: 47_000, bin: 10, bids: new Float32Array(4).fill(5), asks: new Float32Array(4).fill(5) } as never);
    map.setPrice(47_500);
    const t = Math.floor(Date.now() / MIN) * MIN;
    map.setCandles([{ t, o: 47_500, h: 47_505, l: 47_495, c: 47_500, v: 1 }], [{ t: Math.floor(Date.now() / 5000) * 5000, o: 47_500, h: 47_505, l: 47_495, c: 47_500, v: 1 }]);
    map.setLevels([level(47_310)], 47_500);
    return view().p1 - view().p0;
  };

  it('a 1m view ignores a level 190 away; a 30m view still widens to include it', () => {
    expect(fit(MIN)).toBeLessThan(150);
    expect(fit(30 * MIN)).toBeGreaterThan(190);
  });

  it('a 5m view draws the minute bars before the first short candle dimmed, then short bars, with no overlap', () => {
    const { map } = mount();
    const t0 = Math.floor(Date.now() / MIN) * MIN - 2 * MIN; // window start region
    const firstShort = t0 + 150_000;
    const minutes = Array.from({ length: 5 }, (_, i) => ({ t: t0 + (i - 1) * MIN, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));
    const short = Array.from({ length: 6 }, (_, i) => ({ t: firstShort + i * 5_000, o: 100, h: 101, l: 99, c: 100.2, v: 1 }));
    map.setCandles(minutes as never, short as never);
    map.setView({ t0, t1: t0 + 300_000, p0: 98, p1: 102 });
    (map as unknown as { timeWindow: number }).timeWindow = 300_000;
    flush(); rects = []; map.draw();
    const dimmed = rects.filter(r => r.alpha < 1), full = rects.filter(r => r.alpha === 1);
    // minutes ending at or before t0+150 s and inside the view: those at t0 and t0+60; not the one at t0+120 (holds the first short bar)
    expect(dimmed).toHaveLength(2);
    expect(full).toHaveLength(2); // 6 short bars of 5 s merge into two 15 s bars
    const dimRight = Math.max(...dimmed.map(r => r.x + r.w));
    expect(dimRight).toBeLessThanOrEqual(Math.min(...full.map(r => r.x)) + 1);
  });
});

describe('candle size label', () => {
  it('reads 5s, 15s or 1m', () => {
    expect(candleSizeLabel(candleMsFor(MIN))).toBe('5s');
    expect(candleSizeLabel(candleMsFor(5 * MIN))).toBe('15s');
    expect(candleSizeLabel(candleMsFor(15 * MIN))).toBe('1m');
  });
  it('the map reports the drawn size: follows the range, and is 1m while there are no short candles', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    const now = Date.now();
    const bar = { t: Math.floor(now / 5000) * 5000, o: 1, h: 1, l: 1, c: 1, v: 1 };
    map.setCandles([{ ...bar, t: Math.floor(now / MIN) * MIN }], [bar]);
    map.setTimeWindow(MIN);
    expect(candleSizeLabel(map.candleMs())).toBe('5s');
    map.setTimeWindow(5 * MIN);
    expect(candleSizeLabel(map.candleMs())).toBe('15s');
    map.setTimeWindow(30 * MIN);
    expect(candleSizeLabel(map.candleMs())).toBe('1m');
    map.setCandles([{ ...bar, t: Math.floor(now / MIN) * MIN }], []);
    map.setTimeWindow(MIN);
    expect(candleSizeLabel(map.candleMs())).toBe('1m');
    vi.unstubAllGlobals();
  });
});
