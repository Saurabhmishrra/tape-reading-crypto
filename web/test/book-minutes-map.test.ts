// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GridColumn } from '../src/types';
import { MapRenderer } from '../src/ui/map/renderer';

const M = 60_000;
const T = 1_800_000_000_000;
const second = (t: number): GridColumn => ({ t, p0: 50_000, bin: 10, archivedVenues: 4, bids: Float32Array.of(1e6, 0), asks: Float32Array.of(0, 1e6) });
const minute = (t: number) => ({ t, p0: 50_000, bin: 10, archivedVenues: 4, n: 60, bids: Float32Array.of(2e6, 0), asks: Float32Array.of(0, 3e6) });

beforeEach(() => {
  const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  HTMLCanvasElement.prototype.getContext = (() => fn) as never;
});
afterEach(() => vi.unstubAllGlobals());

function mount(source: 'live' | 'demo' = 'live') {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  return new MapRenderer(canvas, source);
}

it('holds minutes, moves the data span back, and clears on reset', () => {
  const map = mount();
  map.reset(10);
  map.pushColumn(second(T + 30 * M));
  map.restoreMinutes([minute(T + M), minute(T)]);
  expect(map.lastMinute()).toBe(T + M);
  expect(map.dataSpan()?.oldest).toBe(T);
  map.restoreMinutes([minute(T + 2 * M)]); // refresh merges
  expect(map.lastMinute()).toBe(T + 2 * M);
  map.reset(10);
  expect(map.lastMinute()).toBeNull();
  expect(map.dataSpan()).toBeNull();
});

it('demo mode has no minute layer', () => {
  const map = mount('demo');
  map.restoreMinutes([minute(T)]);
  expect(map.lastMinute()).toBeNull();
});

it('drops minutes older than 24 h behind the newest', () => {
  const map = mount();
  map.reset(10);
  map.pushColumn(second(T + 25 * 3_600_000));
  map.restoreMinutes([minute(T), minute(T + 24 * 3_600_000 + M)]);
  expect(map.dataSpan()?.oldest).toBe(T + 24 * 3_600_000 + M);
});
