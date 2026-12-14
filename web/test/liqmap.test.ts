// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer } from '../src/ui/map/renderer';
import { mountChartControls } from '../src/ui/map/controls';
import { setHover } from '../src/ui/crosshair';
import { STALE_AFTER_MIN } from '../src/config';
import {
  barLen, ladderCaption, ladderRows, ladderScale, LADDER_W, LIQ_COLOR, liqZones, mapAge, parseLiqMap, isLiqCoin, STOP_COLOR,
  skewText, syntheticLiqMap, topZones, zoneLabel,
} from '../src/ui/map/liqmap';
import type { LiqMap } from '../src/types';

const zeros = (n: number) => new Array<number>(n).fill(0);
function mk(over: Partial<LiqMap> = {}, n = 20): LiqMap {
  return {
    bin: 1, p0: 90, n, range: 0.08,
    long_liq: zeros(n), short_liq: zeros(n), long_stop: zeros(n), short_stop: zeros(n),
    long_tp: zeros(n), short_tp: zeros(n), long_entry: zeros(n), short_entry: zeros(n),
    skew: { long_usd: 1.1e9, short_usd: 0.9e9, long_upnl_usd: 0, short_upnl_usd: 0, long_in_profit_usd: 682e6, short_in_profit_usd: 369e6, long_wallets: 8, short_wallets: 6 },
    ...over,
  };
}

describe('parseLiqMap', () => {
  it('accepts a well-formed map and ignores bad ones without throwing', () => {
    expect(parseLiqMap(mk())).not.toBeNull();
    for (const bad of [undefined, null, 5, 'x', [], {}, { ...mk(), n: 3 }, { ...mk(), long_liq: [1, 2] }, { ...mk(), bin: 0 },
      { ...mk(), skew: undefined }, { ...mk(), short_tp: zeros(20).map((_, i) => (i === 3 ? -1 : 0)) },
      { ...mk(), long_stop: zeros(20).map((_, i) => (i === 3 ? NaN : 0)) }, { ...mk(), p0: 'a' }]) {
      expect(() => parseLiqMap(bad)).not.toThrow();
      expect(parseLiqMap(bad)).toBeNull();
    }
  });
});

describe('zones', () => {
  it('does not attribute a combined zone to its larger side', () => {
    const map = mk();
    map.long_liq[9] = 6e6;
    map.short_liq[10] = 5e6;
    const zones = topZones(map, 90, 110);
    expect(zones).toHaveLength(1);
    expect(zoneLabel(zones[0]!)).toBe('Mixed liq $11.0M');
  });
  it('centres a zone on its peak: neighbours with at least 20% of the peak, at most 3 bins either side', () => {
    const long_liq = zeros(30);
    [[6, 5e6], [7, 2.5e6], [8, 2.5e6], [9, 3e6], [10, 10e6], [11, 2e6], [12, 1e6]].forEach(([i, v]) => { long_liq[i!] = v!; });
    const zones = liqZones(mk({ long_liq }, 30), 90, 120);
    // peak 10 takes 7..11 (12 is under 20% of the peak, 6 is 4 bins away); then 6 is its own zone
    expect(zones).toEqual([
      { lo: 96, hi: 97, usd: 5e6, side: 'long' },
      { lo: 97, hi: 102, usd: 20e6, side: 'long' },
      { lo: 102, hi: 103, usd: 1e6, side: 'long' },
    ]);
  });
  it('does not bridge empty bins: thin liquidations spread over a wide range stay separate zones', () => {
    const long_liq = zeros(30); long_liq[2] = 5e6; long_liq[4] = 5e6;
    expect(liqZones(mk({ long_liq }, 30), 90, 120).map(z => [z.lo, z.hi])).toEqual([[92, 93], [94, 95]]);
  });
  it('takes the side with more USD', () => {
    const short_liq = zeros(20); short_liq[15] = 4e6; short_liq[16] = 4e6;
    expect(liqZones(mk({ short_liq }), 90, 110)[0]!.side).toBe('short');
  });
  it('ranks the 3 biggest and drops zones under 5% of the visible total', () => {
    const long_liq = zeros(60);
    [[1, 30e6], [10, 20e6], [20, 10e6], [30, 5e6], [50, 0.5e6]].forEach(([i, v]) => { long_liq[i!] = v!; });
    const zones = topZones(mk({ long_liq }, 60), 90, 150);
    expect(zones.map(z => z.usd)).toEqual([30e6, 20e6, 10e6]);
    const small = zeros(60); small[1] = 30e6; small[10] = 1e6; small[20] = 10e6;
    expect(topZones(mk({ long_liq: small }, 60), 90, 150).map(z => z.usd)).toEqual([30e6, 10e6]); // 1M of 41M is under 5%
  });
  it('counts only the view: a zone off screen does not set the total', () => {
    const long_liq = zeros(60); long_liq[1] = 1e6; long_liq[40] = 90e6;
    expect(topZones(mk({ long_liq }, 60), 90, 100).map(z => z.usd)).toEqual([1e6]);
    expect(topZones(mk({}), 90, 110)).toEqual([]);
  });
  it('labels a zone', () => {
    expect(zoneLabel({ lo: 1, hi: 2, usd: 28e6, side: 'long' })).toBe('Longs liq $28.0M');
    expect(zoneLabel({ lo: 1, hi: 2, usd: 12e6, side: 'short' })).toBe('Shorts liq $12.0M');
  });
});

describe('ladder rows and scaling', () => {
  const m = mk({ long_liq: zeros(20).map((_, i) => (i === 4 ? 4e6 : 0)), short_tp: zeros(20).map((_, i) => (i === 5 ? 1e6 : 0)) });
  const yAt = (pxPerPrice: number) => (price: number) => (110 - price) * pxPerPrice;
  it('keeps one row per bin while bins are tall enough', () => {
    const rows = ladderRows(m, 90, 110, yAt(20));
    expect(rows).toHaveLength(20);
    expect(rows[4]).toMatchObject({ lo: 94, hi: 95, longLiq: 4e6, yTop: 300, yBot: 320 });
    expect(rows[5]!.shortTp).toBe(1e6);
  });
  it('merges bins into pixel rows when zoomed out (3 px minimum)', () => {
    const rows = ladderRows(m, 90, 110, yAt(1)); // 1 px per bin: groups of 3
    expect(rows.length).toBeLessThanOrEqual(8);
    expect(rows.every(r => Math.abs(r.yBot - r.yTop) >= 3 - 1e-9 || r.hi >= 110)).toBe(true);
    const sum = (k: 'longLiq' | 'shortTp') => rows.reduce((s, r) => s + r[k], 0);
    expect(sum('longLiq')).toBe(4e6); // nothing lost by merging
    expect(sum('shortTp')).toBe(1e6);
  });
  it('sqrt-scales bar length to the visible maximum', () => {
    expect(barLen(4, 4, 80)).toBe(80);
    expect(barLen(1, 4, 80)).toBeCloseTo(40);
    expect(barLen(0, 4, 80)).toBe(0);
    expect(barLen(9, 4, 80)).toBe(80); // clamped
    const rows = ladderRows(m, 90, 110, yAt(20));
    expect(ladderScale(rows)).toEqual({ bars: 4e6, entries: 0 });
  });
  it('captions with the coverage share', () => {
    expect(ladderCaption(0.16)).toBe('HL positions · 16% of OI');
    expect(ladderCaption(null)).toBe('HL positions');
  });
});

describe('header readout and age', () => {
  it('reads the skew', () => {
    expect(skewText(mk().skew)).toBe('HL longs $1.1B · shorts $0.9B · in profit 62% / 41%');
    expect(skewText({ ...mk().skew, long_usd: 0, short_usd: 0 })).toBeNull();
  });
  it('is stale past the grader threshold', () => {
    const now = 10_000_000_000;
    expect(mapAge(now - STALE_AFTER_MIN * 60_000, now).stale).toBe(false);
    expect(mapAge(now - (STALE_AFTER_MIN + 1) * 60_000, now)).toEqual({ minutes: STALE_AFTER_MIN + 1, stale: true });
  });
  it('only BTC and ETH carry a map', () => {
    expect(isLiqCoin('BTC') && isLiqCoin('ETH')).toBe(true);
    expect(isLiqCoin('SOL')).toBe(false);
  });
  it('the demo map is valid, one-sided around the price, and has zones', () => {
    const d = syntheticLiqMap(97_000, 25);
    expect(parseLiqMap(d)).not.toBeNull();
    const priceBin = Math.round((97_000 - d.p0) / 25);
    expect(d.long_liq.slice(priceBin).every(v => v === 0)).toBe(true);
    expect(d.short_liq.slice(0, priceBin + 1).every(v => v === 0)).toBe(true);
    expect(topZones(d, d.p0, d.p0 + d.n * d.bin).length).toBeGreaterThan(0);
  });
});

// ---- renderer ----------------------------------------------------------------------------------------------------

const T0 = 1_000_000_000;
const VIEW = { t0: T0, t1: T0 + 600_000, p0: 90, p1: 110 };
const PLOT_W = 800 - 69;

describe('map renderer with a liquidation map', () => {
  let frames: Array<() => void> = [];
  let phone = false;
  let texts: string[] = [];
  let fills: Array<{ style: string; x: number; w: number }> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };

  beforeEach(() => {
    frames = []; texts = []; fills = []; phone = false;
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ get matches() { return phone; }, addEventListener() {}, removeEventListener() {} }));
    let fillStyle = '';
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return (s: string) => ({ width: s.length * 6 });
        if (k === 'fillText') return (s: string) => { texts.push(s); };
        if (k === 'fillRect') return (x: number, _y: number, w: number) => { fills.push({ style: fillStyle, x, w }); };
        return fn;
      },
      set: (_t, k, v) => { if (k === 'fillStyle') fillStyle = String(v); return true; },
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; setHover(null); });

  function mount() {
    const root = document.createElement('section');
    root.className = 'map';
    const canvas = document.createElement('canvas');
    root.append(canvas);
    document.body.append(root);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    const map = new MapRenderer(canvas, 'live');
    const controls = mountChartControls(root, map, false);
    map.setView(VIEW);
    flush();
    return { map, root, header: root.querySelector<HTMLElement>('.chart-header')! };
  }
  const draw = (map: MapRenderer) => { texts = []; fills = []; map.setView(VIEW); flush(); };
  const liq = () => mk({ long_liq: zeros(20).map((_, i) => (i === 4 ? 4e6 : 0)), long_stop: zeros(20).map((_, i) => (i === 6 ? 1e6 : 0)) });
  const bars = (style: string) => fills.filter(f => f.style === style);

  it('draws yellow liquidation and magenta stop bars growing left from the axis edge, inside the 96 px column', () => {
    const { map } = mount();
    map.setLiqMap(liq(), 0.16, null);
    draw(map);
    expect(map.ladderWidth()).toBe(LADDER_W);
    const y = bars(LIQ_COLOR).find(f => f.w > 5 && f.w < LADDER_W)!;
    expect(y.x + y.w).toBeCloseTo(PLOT_W);
    expect(y.x).toBeGreaterThanOrEqual(PLOT_W - LADDER_W);
    expect(bars(STOP_COLOR).length).toBeGreaterThan(0);
    expect(texts).toContain('HL positions');
    expect(texts).toContain('16% of OI');
  });

  it('is on by default and the Liq map layer hides ladder, bands and readout', () => {
    const { map, header } = mount();
    const button = header.querySelector<HTMLButtonElement>('[data-layer="liqmap"]')!;
    expect(button.textContent).toBe('Liq map');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    map.setLiqMap(liq(), 0.16, null);
    draw(map);
    const readout = header.querySelector<HTMLElement>('[data-liq-readout]')!;
    expect(readout.hidden).toBe(false);
    expect(readout.textContent).toBe('HL longs $1.1B · shorts $0.9B · in profit 62% / 41%');
    expect(texts.some(t => t.startsWith('Longs liq'))).toBe(true);
    button.click();
    flush();
    draw(map);
    expect(map.ladderWidth()).toBe(0);
    expect(texts).not.toContain('HL positions');
    expect(texts.some(t => t.startsWith('Longs liq'))).toBe(false);
    expect(readout.hidden).toBe(true);
  });

  it('draws nothing extra without a map (old grader output)', () => {
    const { map, header } = mount();
    draw(map);
    expect(map.ladderWidth()).toBe(0);
    expect(texts).not.toContain('HL positions');
    expect(header.querySelector<HTMLElement>('[data-liq-readout]')!.hidden).toBe(true);
  });

  it('other markets have no wallet label on top of book history', () => {
    const { map } = mount();
    map.setLiqSupported(false);
    map.setLiqMap(null);
    draw(map);
    expect(texts).not.toContain('Liq map: BTC and ETH');
    expect(map.ladderWidth()).toBe(0);
  });

  it('hides the ladder on the phone layout', () => {
    phone = true;
    const { map } = mount();
    map.setLiqMap(liq(), 0.16, null);
    draw(map);
    expect(map.ladderWidth()).toBe(0);
    expect(texts).not.toContain('HL positions');
  });

  it('a map older than the stale threshold says so', () => {
    const { map, header } = mount();
    map.setLiqMap(liq(), 0.16, Date.now() - (STALE_AFTER_MIN + 10) * 60_000);
    draw(map);
    expect(texts.some(t => /^stale \d+ min$/.test(t))).toBe(true);
    expect(header.querySelector<HTMLElement>('[data-liq-readout]')!.textContent).toMatch(/· stale \d+ min$/);
    map.setLiqMap(liq(), 0.16, Date.now());
    draw(map);
    expect(texts.some(t => /^stale/.test(t))).toBe(false);
  });

  it('a reset drops the map', () => {
    const { map } = mount();
    map.setLiqMap(liq(), 0.16, null);
    map.reset(1);
    expect(map.ladderWidth()).toBe(0);
  });
});
