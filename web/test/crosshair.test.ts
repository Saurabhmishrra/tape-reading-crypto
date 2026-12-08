// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentHover, onHover, setHover } from '../src/ui/crosshair';
import { MapRenderer, istHm } from '../src/ui/map/renderer';
import { mountPaneStack } from '../src/ui/panes/stack';

const T0 = 1_000_000_000;
const MIN = 60_000;
const candles = Array.from({ length: 30 }, (_, i) => ({ t: T0 + i * MIN, o: 100, h: 101, l: 99, c: 100, v: 1 }));

describe('shared hover', () => {
  afterEach(() => setHover(null));

  it('publishes and clears, notifying subscribers until they unsubscribe', () => {
    const seen: Array<unknown> = [];
    const off = onHover(h => seen.push(h));
    setHover({ t: 5, source: 'map' });
    expect(currentHover()).toEqual({ t: 5, source: 'map' });
    setHover({ t: 5, source: 'map' }); // unchanged: no repeat
    setHover(null);
    expect(currentHover()).toBeNull();
    off();
    setHover({ t: 6, source: 'pane' });
    expect(seen).toEqual([{ t: 5, source: 'map' }, null]);
  });
});

describe('crosshair across chart and panes', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  let log: string[] = [];

  beforeEach(() => {
    frames = [];
    log = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const fn: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'fillText') return (label: string) => { log.push(`text:${label}`); };
        return fn;
      },
      set: (_t, k, v) => { if (k === 'strokeStyle') log.push(`stroke:${v}`); return true; },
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
    canvas.setPointerCapture = () => {};
    canvas.releasePointerCapture = () => {};
    const map = new MapRenderer(canvas, 'live');
    map.setCandles(candles as never);
    flush();
    const ptr = (type: string, x: number, y: number) =>
      canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1 }));
    return { canvas, map, ptr };
  }
  const HOVER_STROKE = 'rgb(232 234 237 / 0.35)';

  it('hovering the map publishes source "map" and leaving clears it', () => {
    const { ptr } = mount();
    ptr('pointermove', 300, 200);
    expect(currentHover()?.source).toBe('map');
    expect(currentHover()!.t).toBeGreaterThan(0);
    ptr('pointerleave', 300, 200);
    expect(currentHover()).toBeNull();
  });

  it('hovering a pane publishes source "pane" and the map draws only the vertical line', () => {
    const { map, ptr } = mount();
    ptr('pointermove', 300, 200);
    flush();
    expect(log).toContain('text:Price'); // the map's own crosshair carries a tooltip
    ptr('pointerleave', 300, 200);
    flush();
    log.length = 0;

    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    const stack = mountPaneStack(cell, 4);
    const v = (map as unknown as { view: { t0: number; t1: number } }).view;
    window.dispatchEvent(new CustomEvent('map:view', { detail: { t0: v.t0, t1: v.t1, plotLeft: 0, plotWidth: 700 } }));
    const slot = stack.slots[0]!;
    slot.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 70, width: 980, height: 70, x: 0, y: 0, toJSON() {} }) as DOMRect;
    slot.canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: 350, clientY: 30 }));
    expect(currentHover()?.source).toBe('pane');
    expect(currentHover()!.t).toBeCloseTo((v.t0 + v.t1) / 2, -2);
    flush();
    expect(log).toContain(`stroke:${HOVER_STROKE}`);
    expect(log).not.toContain('text:Price');
    slot.canvas.dispatchEvent(new PointerEvent('pointerleave'));
    expect(currentHover()).toBeNull();
  });

  it('the time axis draws the hover tag', () => {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    mountPaneStack(cell, 4);
    const t0 = Date.UTC(2026, 11, 7, 17, 30);
    window.dispatchEvent(new CustomEvent('map:view', { detail: { t0, t1: t0 + 30 * MIN, plotLeft: 0, plotWidth: 900 } }));
    flush();
    log.length = 0;
    const t = t0 + 7 * MIN + 30_000; // 23:07 IST, not a tick
    setHover({ t, source: 'map' });
    flush();
    expect(log).toContain(`text:${istHm(t)}`);
  });
});
