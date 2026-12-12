// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapRenderer, istHm, type View } from '../src/ui/map/renderer';
import { mountChartControls } from '../src/ui/map/controls';

const T0 = 1_000_000_000;
const MIN = 60_000;
const candles = Array.from({ length: 30 }, (_, i) => ({ t: T0 + i * MIN, o: 100, h: 101, l: 99, c: 100, v: 1 }));
const col = (t: number) => ({ t, p0: 100, bin: 1, bids: new Float32Array(4).fill(5), asks: new Float32Array(4).fill(5) }) as never;

describe('price axis, Auto, Back to live, ranges and book history', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  let texts: string[] = [];

  beforeEach(() => {
    frames = [];
    texts = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'fillText') return (label: string) => { texts.push(label); };
        return fn;
      },
      apply: () => fn,
    });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount(demo = false) {
    const root = document.createElement('section');
    root.className = 'map';
    const canvas = document.createElement('canvas');
    root.append(canvas);
    document.body.append(root);
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} });
    canvas.setPointerCapture = () => {};
    canvas.releasePointerCapture = () => {};
    const map = new MapRenderer(canvas, demo ? 'demo' : 'live');
    const controls = mountChartControls(root, map, demo);
    const modes: Array<{ live: boolean; autoPrice: boolean }> = [];
    const hooks = (map as unknown as { hooks: Record<string, unknown> }).hooks;
    const original = hooks.mode as (m: { live: boolean; autoPrice: boolean }) => void;
    map.setHooks({ ...(hooks as object), mode: m => { modes.push(m); original(m); } });
    map.setCandles(candles as never);
    flush();
    const view = () => (map as unknown as { view: View }).view;
    const ptr = (type: string, x: number, y: number) =>
      canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1 }));
    const gutterX = () => 800 - map.priceAxisWidth() / 2;
    const axisDrag = (dy: number) => { ptr('pointerdown', gutterX(), 200); ptr('pointermove', gutterX(), 200 + dy); ptr('pointerup', gutterX(), 200 + dy); flush(); };
    return { root, canvas, map, controls, view, ptr, modes, axisDrag, gutterX };
  }

  it('dragging the price axis scales price around the centre and turns auto off', () => {
    const { view, modes, axisDrag } = mount();
    const before = { ...view() };
    axisDrag(60);
    expect(view().p1 - view().p0).toBeGreaterThan(before.p1 - before.p0);
    expect((view().p0 + view().p1) / 2).toBeCloseTo((before.p0 + before.p1) / 2, 9);
    expect(modes.at(-1)!.autoPrice).toBe(false);
  });

  it('double-clicking the price axis turns auto back on', () => {
    const { canvas, view, modes, axisDrag, gutterX } = mount();
    axisDrag(60);
    const scaled = view().p1 - view().p0;
    canvas.dispatchEvent(new MouseEvent('dblclick', { clientX: gutterX(), clientY: 200 }));
    flush();
    expect(modes.at(-1)!.autoPrice).toBe(true);
    expect(view().p1 - view().p0).toBeLessThan(scaled);
  });

  it('setAutoPrice(true) refits', () => {
    const { map, view, modes, axisDrag } = mount();
    axisDrag(60);
    const scaled = view().p1 - view().p0;
    map.setAutoPrice(true);
    flush();
    expect(modes.at(-1)!.autoPrice).toBe(true);
    expect(view().p1 - view().p0).toBeLessThan(scaled);
  });

  it('a plot drag never turns auto off', () => {
    const { ptr, modes } = mount();
    ptr('pointerdown', 400, 200); ptr('pointermove', 300, 300); ptr('pointerup', 300, 300);
    flush();
    expect(modes.some(m => !m.autoPrice)).toBe(false);
  });

  it('the range buttons are 1m, 5m, 15m, 30m, 1h, 4h and 24h with 30m pressed on a live map', () => {
    const { root } = mount();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-range]')];
    expect(buttons.map(b => b.textContent)).toEqual(['1m', '5m', '15m', '30m', '1h', '4h', '24h']);
    expect(buttons.map(b => b.dataset.range)).toEqual(['1', '5', '15', '30', '60', '240', '1440']);
    expect(buttons.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent)).toEqual(['30m']);
  });

  it('a live map shows 30 minutes; demo keeps its own default with the same buttons', () => {
    const live = mount();
    expect(live.view().t1 - live.view().t0).toBe(30 * MIN);
    document.body.innerHTML = '';
    const demo = mount(true);
    const buttons = [...demo.root.querySelectorAll<HTMLButtonElement>('[data-range]')];
    expect(buttons.map(b => b.textContent)).toEqual(['1m', '5m', '15m', '30m', '1h', '4h', '24h']);
    expect(buttons.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent)).toEqual(['15m']);
  });

  it('Back to live shows only while paused and returns to live when clicked; the Recenter button is gone', () => {
    const { root, ptr, modes, view, map } = mount();
    map.reset();
    map.setCandles(candles as never);
    for (let i = 0; i < 40; i++) map.pushColumn(col(T0 + 29 * MIN + i * 1000));
    for (let i = 0; i < 80; i++) flush();
    expect(root.textContent).not.toMatch(/Recenter/);
    const back = root.querySelector<HTMLElement>('[data-back-to-live]')!;
    expect(back.hidden).toBe(true);
    ptr('pointerdown', 400, 200); ptr('pointermove', 500, 200); ptr('pointerup', 500, 200);
    flush();
    expect(modes.at(-1)!.live).toBe(false);
    expect(back.hidden).toBe(false);
    back.querySelector('button')!.click();
    for (let i = 0; i < 80; i++) flush();
    expect(modes.at(-1)!.live).toBe(true);
    expect(back.hidden).toBe(true);
    const span = view().t1 - view().t0;
    expect(view().t1).toBeCloseTo(T0 + 29 * MIN + 40_000 + 0.1 * span, 0);
  });

  it('the Auto button shows on the price axis only while auto price is off', () => {
    const { root, axisDrag } = mount();
    const auto = root.querySelector<HTMLButtonElement>('.price-auto')!;
    expect(auto.parentElement).toBe(root);
    expect(auto.hidden).toBe(true);
    axisDrag(60);
    expect(auto.hidden).toBe(false);
    auto.click();
    flush();
    expect(auto.hidden).toBe(true);
  });

  it('the area before the oldest heat column is hatched and labelled with when book history starts', () => {
    const { map, view } = mount();
    map.reset();
    map.setCandles(candles as never);
    const oldest = T0 + 29 * MIN;
    map.pushColumn(col(oldest));
    flush();
    expect(view().t0).toBeLessThan(oldest);
    expect(texts).toContain(`Book history starts ${istHm(oldest)}`);
  });

  it('no book-history label when the view starts at or after the oldest column, or with no columns', () => {
    const { map } = mount();
    flush();
    expect(texts.some(t => t.startsWith('Book history'))).toBe(false);
    map.reset();
    map.setCandles(candles as never);
    const oldest = T0 + 29 * MIN;
    map.pushColumn(col(oldest));
    map.setView({ t0: oldest, t1: oldest + 5 * MIN, p0: 90, p1: 110 });
    texts = [];
    flush();
    expect(texts.some(t => t.startsWith('Book history'))).toBe(false);
  });
});
