// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer, type MapViewDetail } from '../src/ui/map/renderer';
import { mountChartControls } from '../src/ui/map/controls';
import { mountPaneStack } from '../src/ui/panes/stack';
import { drawTimeAxis } from '../src/ui/panes/timeAxis';

const css = readFileSync(resolve(process.cwd(), 'src/ui/styles.css'), 'utf8');
const rect = (width: number, height = 400) =>
  ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON() {} }) as DOMRect;

let observers: Array<() => void> = [];
let phone = false;

beforeEach(() => {
  observers = [];
  phone = false;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
  const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
  HTMLCanvasElement.prototype.getContext = (() => fn) as never;
});
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

function mountMap(host: HTMLElement | null = null) {
  const root = document.createElement('section');
  root.className = 'map';
  const plot = document.createElement('div');
  plot.className = 'map-plot';
  const canvas = document.createElement('canvas');
  plot.append(canvas);
  root.append(plot);
  document.body.append(root);
  canvas.getBoundingClientRect = () => rect(800);
  const map = new MapRenderer(canvas, 'live');
  const controls = mountChartControls(root, map, false, host);
  return { root, canvas, map, controls, header: root.querySelector<HTMLElement>('.chart-header')! };
}

describe('chart header', () => {
  it('sits above the canvas and holds the coin, price, source, status, ranges, overlays and legend', () => {
    const { root, canvas, header, controls } = mountMap();
    controls.setQuote('ETH', 3210.5);
    controls.setSource('Binance perp, 1-minute candles');
    expect(root.firstElementChild).toBe(header);
    expect(header.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.contains(canvas)).toBe(false);
    expect(header.querySelector('[data-market-pair]')!.textContent).toBe('ETH');
    expect(header.querySelector('[data-market-price]')!.textContent).not.toBe('—');
    expect(header.querySelector('.map-reference')!.textContent).toContain('Binance perp');
    expect(header.querySelector('.map-status')).not.toBeNull();
    expect([...header.querySelectorAll('[data-range]')].map(b => b.textContent)).toEqual(['1m', '5m', '15m', '30m', '1h', '4h', '24h']);
    expect(header.querySelector('.legend')).not.toBeNull();
    expect(header.querySelector('[data-back-to-live]')).not.toBeNull();
  });

  it('leaves nothing but the canvas filling the plot box', () => {
    const { root, canvas } = mountMap();
    expect(root.querySelector('.map-overlay')).toBeNull();
    const plot = canvas.parentElement!;
    expect(plot.className).toBe('map-plot');
    expect([...plot.children]).toEqual([canvas]);
    // The header is flow content of the column, so the CSS gives it its own 36 px row.
    expect(css).toMatch(/\.chart-header\s*\{[^}]*height: 36px/);
    expect(css).not.toMatch(/\.map-(overlay|head)\b/);
  });

  it('offers Trades, Liquidations, Sweeps, Levels and Liq map, and Sweeps toggles its layer (on by default)', () => {
    const { header, map } = mountMap();
    const buttons = [...header.querySelectorAll<HTMLButtonElement>('[data-layer]')];
    expect(buttons.map(b => b.textContent)).toEqual(['Trades', 'Liquidations', 'Sweeps', 'Levels', 'Liq map', 'SMA 20']);
    const layers = () => (map as unknown as { layers: Record<string, boolean> }).layers;
    expect(layers().sma).toBe(true);
    expect(layers().liqmap).toBe(true); // on by default
    buttons[5]!.click();
    expect(layers().sma).toBe(false);
    expect(layers().sweeps).toBe(true);
    buttons[2]!.click();
    expect(layers().sweeps).toBe(false);
    expect(buttons[2]!.getAttribute('aria-pressed')).toBe('false');
    buttons[2]!.click();
    expect(layers().sweeps).toBe(true);
  });

  it('at 1280 px drops the legend into the time axis row instead of overlapping the plot', () => {
    const stack = mountPaneStack(document.createElement('section'), 2);
    const host = stack.root.querySelector<HTMLElement>('.axis-legend-host')!;
    const { header } = mountMap(host);
    const legend = header.querySelector<HTMLElement>('.legend')!;
    const size = (el: Element, key: string, value: number) => Object.defineProperty(el, key, { value, configurable: true });
    for (const child of header.querySelector('.map-market')!.children) size(child, 'scrollWidth', 150);
    size(header.querySelector('.map-toolbar')!, 'offsetWidth', 330);
    size(legend, 'offsetWidth', 280);
    size(header, 'clientWidth', 884); // the map column at 1280 px: 1280 - 396
    observers.forEach(fit => fit());
    expect(legend.parentElement).toBe(host);
    expect(header.contains(legend)).toBe(false);
    size(header, 'clientWidth', 1500);
    observers.forEach(fit => fit());
    expect(legend.parentElement).toBe(header);
  });

  it('refits when the source or status text changes after mount', async () => {
    const stack = mountPaneStack(document.createElement('section'), 2);
    const host = stack.root.querySelector<HTMLElement>('.axis-legend-host')!;
    const { header, controls } = mountMap(host);
    const legend = header.querySelector<HTMLElement>('.legend')!;
    const size = (el: Element, key: string, value: number | (() => number)) =>
      Object.defineProperty(el, key, { get: typeof value === 'function' ? value : () => value, configurable: true });
    for (const child of header.querySelector('.map-market')!.children) size(child, 'scrollWidth', () => (child.textContent ?? '').length * 7 + 20);
    size(header.querySelector('.map-toolbar')!, 'offsetWidth', 330);
    size(legend, 'offsetWidth', 150);
    size(header, 'clientWidth', 884);
    controls.setSource('Binance perp');
    await new Promise(r => setTimeout(r, 0));
    expect(legend.parentElement).toBe(header);
    controls.setSource('Binance perp, 1-minute candles, partial depth history from the shared archive and the local cache');
    await new Promise(r => setTimeout(r, 0));
    expect(legend.parentElement).toBe(host);
    controls.setSource('Binance perp');
    await new Promise(r => setTimeout(r, 0));
    expect(legend.parentElement).toBe(header);
  });

  it('keeps a compact heat legend with the full wording in its tooltip', () => {
    const { header } = mountMap();
    const legend = header.querySelector<HTMLElement>('.legend')!;
    expect(legend.textContent).not.toContain('Resting');
    expect(legend.title).toMatch(/resting bids/i);
    expect(legend.title).toMatch(/resting asks/i);
    expect(legend.querySelectorAll('b')).toHaveLength(2);
  });
});

describe('pane stack', () => {
  const cell = () => {
    const el = document.createElement('section');
    el.getBoundingClientRect = () => rect(980, 300);
    document.body.append(el);
    return el;
  };
  const view = (plotWidth: number): MapViewDetail => ({ t0: 0, t1: 1_800_000, plotLeft: 0, plotWidth });
  const send = (detail: MapViewDetail) => window.dispatchEvent(new CustomEvent('map:view', { detail }));

  it('replaces the tape strip: two time panes, the axis, and the table below it in the panes row sized by clamp(260px, 32vh, 350px), so the map gets the height', () => {
    const c = cell();
    const stack = mountPaneStack(c, 2);
    expect(stack.slots).toHaveLength(2);
    expect(stack.root.querySelectorAll('.pane')).toHaveLength(2);
    expect(stack.axis.tagName).toBe('CANVAS');
    expect(stack.slots.every(s => s.canvas.tagName === 'CANVAS' && s.title.textContent === '')).toBe(true);
    expect(c.querySelector('.strip, .strip-canvas')).toBeNull();
    expect(css).toContain('grid-template-rows: 50px minmax(0, 1fr) clamp(260px, 32vh, 350px) auto');
    expect(css).toMatch(/\.panes-stack[^}]*22px auto/);
    expect(css).toContain("grid-template-rows: minmax(0, 1.15fr) minmax(0, 1fr) 22px auto");
    const kids = [...stack.root.children].map(k => k.className);
    expect(kids).toEqual(['pane', 'pane', 'panes-axis', 'panes-table']); // the table sits below the axis
    expect(stack.tableHost.hidden).toBe(false);
    expect(css).not.toMatch(/\.strip\b/);
  });

  it('follows map:view for the plot edges and the gutter', () => {
    const stack = mountPaneStack(cell(), 2);
    expect(stack.view()).toBeNull();
    send(view(900));
    for (const slot of stack.slots) {
      expect(slot.el.style.getPropertyValue('--plot-width')).toBe('900px');
      expect(slot.el.style.getPropertyValue('--plot-left')).toBe('0px');
      expect(slot.el.style.getPropertyValue('--gutter')).toBe('80px');
    }
    send(view(905));
    expect(stack.slots[1]!.el.style.getPropertyValue('--plot-width')).toBe('905px');
    expect(stack.slots[1]!.el.style.getPropertyValue('--gutter')).toBe('75px');
    expect(stack.view()!.plotWidth).toBe(905);
  });

  it('keeps both CVD and OI on the phone without the venue table', () => {
    phone = true;
    const stack = mountPaneStack(cell(), 2);
    expect(stack.slots).toHaveLength(2);
    expect(stack.root.querySelectorAll('.pane')).toHaveLength(2);
    expect(stack.tableHost.hidden).toBe(true); // no table on the phone
    expect(css).toMatch(/@media \(max-width: 899px\)[\s\S]*\.panes \{ height: 200px/);
    expect(css).toMatch(/\.chart-header \{[^}]*flex-wrap: wrap/);
  });
});

describe('time axis', () => {
  it('labels IST times from map:view', () => {
    const labels: string[] = [];
    const g = new Proxy({}, { get: (_t, k) => (k === 'fillText' ? (s: string) => labels.push(s) : () => {}), set: () => true }) as never;
    // 17:30 to 18:00 UTC is 23:00 to 23:30 IST.
    const t0 = Date.UTC(2026, 11, 7, 17, 30);
    drawTimeAxis(g, { t0, t1: t0 + 30 * 60_000, plotLeft: 0, plotWidth: 900 }, 980, 22, null);
    expect(labels).toContain('23:05');
    expect(labels.every(l => /^\d\d:\d\d$/.test(l))).toBe(true);
  });
});

describe('pane stack resize', () => {
  it('tells the panes to repaint when the stack is resized (a height-only change with a paused view)', () => {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => rect(900);
    document.body.append(cell);
    const stack = mountPaneStack(cell, 2);
    const seen = vi.fn();
    stack.root.addEventListener('panes:change', seen);
    observers.forEach(fit => fit());
    expect(seen).toHaveBeenCalled();
  });
});
