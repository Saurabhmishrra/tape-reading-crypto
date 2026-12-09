// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VENUES } from '../src/config';
import { CvdSeries } from '../src/data/cvd';
import { saveCvd } from '../src/data/cvdStore';
import { mountCvdPanes } from '../src/ui/panes/cvdPanes';
import { mountPaneStack } from '../src/ui/panes/stack';
import { istHm } from '../src/ui/map/renderer';

const kinds = VENUES.map(v => v.kind);
const K = kinds.length;
const T = 1_700_000_000_000 - (1_700_000_000_000 % 5000);

function chunk(t0: number, n: number, net: number) {
  const buy = new Float32Array(n * K), sell = new Float32Array(n * K);
  for (let i = 0; i < n; i++) buy[i * K] = net; // venue 0 is perp
  return { t0, dt: 250, n, buy, sell };
}
/** A series with `buckets` 5 s buckets from `t0`, each worth `perPerp` of perp flow (20 chunks of 250 ms). */
function series(t0: number, buckets: number, perBucket: number): CvdSeries {
  const s = new CvdSeries();
  for (let i = 0; i < buckets; i++) s.addLanes(chunk(t0 + i * 5000, 20, perBucket / 20), kinds);
  return s;
}
const lastV = (s: CvdSeries) => { const l = s.lines(0, Infinity).perp; return l[l.length - 1]?.v ?? 0; };

describe('CvdSeries.stitch', () => {
  it('continues the server line with local buckets, no break', () => {
    const server = series(T, 10, 100); // keys T..T+45000, end T+50000
    const local = series(T + 50_000, 4, 7);
    const out = CvdSeries.stitch(server, local);
    const { perp } = out.lines(0, Infinity);
    expect(perp.some(p => p === null)).toBe(false);
    expect(out.firstT()).toBe(T);
    expect(out.endT()).toBe(T + 70_000);
    expect(lastV(out)).toBeCloseTo(10 * 100 + 4 * 7, 3);
  });

  it('a local start 60 s after X gets a break', () => {
    const server = series(T, 10, 100);
    const local = series(T + 110_000, 2, 7);
    const out = CvdSeries.stitch(server, local);
    expect(out.lines(0, Infinity).perp.filter(p => p === null)).toHaveLength(1);
    expect(lastV(out)).toBeCloseTo(1000 + 14, 3);
  });

  it('the server partial last bucket is replaced by the local bucket', () => {
    const server = series(T, 10, 100);
    server.addLanes(chunk(T + 50_000, 4, 1000), kinds); // partial bucket at T+50000, end T+51000
    const local = series(T + 50_000, 2, 7);
    const out = CvdSeries.stitch(server, local);
    expect(lastV(out)).toBeCloseTo(1000 + 14, 3);
  });

  it('empty local gives the server up to X', () => {
    const server = series(T, 10, 100);
    server.addLanes(chunk(T + 50_000, 4, 1000), kinds);
    const out = CvdSeries.stitch(server, new CvdSeries());
    expect(out.endT()).toBe(T + 50_000);
    expect(lastV(out)).toBeCloseTo(1000, 3);
  });

  it('a server with no end returns a copy of local', () => {
    const local = series(T, 3, 7);
    const out = CvdSeries.stitch(new CvdSeries(), local);
    expect(out).not.toBe(local);
    expect(out.endT()).toBe(local.endT());
    expect(lastV(out)).toBeCloseTo(21, 3);
  });
});

describe('cvd panes server history', () => {
  let t = T;
  beforeEach(async () => {
    await saveCvd('BTC', new CvdSeries()); await saveCvd('ETH', new CvdSeries()); // the panes save what they stitch
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); t = T; document.body.innerHTML = ''; });
  afterEach(() => { vi.useRealTimers(); });
  // IndexedDB and microtasks run on the real clock; only setTimeout (the retry) is faked.
  const flush = () => new Promise<void>(r => setImmediate(() => setImmediate(() => setImmediate(() => r()))));

  function mount(fetchHistory: (c: string) => Promise<CvdSeries | null>, demo = false) {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    const stack = mountPaneStack(cell, 4);
    const panes = mountCvdPanes(stack, { demo, now: () => t, fetchHistory });
    window.dispatchEvent(new CustomEvent('map:view', { detail: { t0: T - 3_600_000, t1: T + 60_000, plotLeft: 0, plotWidth: 900 } }));
    return { stack, panes };
  }

  it('setCoin fetches that coin and the title says since the server first bucket', async () => {
    const first = T - 3_600_000;
    const fetchHistory = vi.fn(async () => series(first, 10, 100));
    const { stack, panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    expect(fetchHistory).toHaveBeenCalledWith('BTC');
    expect(panes.series().firstT()).toBe(first);
    await flush();
    expect(stack.slots[0]!.title.textContent).toContain(`since ${istHm(first)}`);
  });

  it('a reply after a coin switch is dropped', async () => {
    let release!: (s: CvdSeries) => void;
    const fetchHistory = vi.fn((c: string) => c === 'BTC' ? new Promise<CvdSeries>(r => { release = r; }) : Promise.resolve(null));
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    panes.setCoin('ETH');
    await flush();
    release(series(T - 600_000, 10, 100));
    await flush();
    expect(panes.series().firstT()).toBeNull();
  });

  it('a lanes hole over 15 s triggers exactly one fetch within 10 s', async () => {
    const fetchHistory = vi.fn(async () => series(T - 600_000, 10, 100));
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    panes.ingest('BTC', chunk(T, 20, 1));
    t += 1000;
    panes.ingest('BTC', chunk(T + 60_000, 20, 1)); // 55 s hole
    await flush();
    panes.ingest('BTC', chunk(T + 130_000, 20, 1)); // another hole, still within 10 s of the last start
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    t += 11_000;
    panes.ingest('BTC', chunk(T + 200_000, 20, 1));
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it('a rejected fetch keeps local data and retries once', async () => {
    const fetchHistory = vi.fn(async () => { throw new Error('down'); });
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    panes.ingest('BTC', chunk(T, 20, 1));
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    expect(panes.series().firstT()).toBe(T);
  });

  it('demo never calls fetchHistory', async () => {
    const fetchHistory = vi.fn(async () => series(T, 3, 1));
    const { panes } = mount(fetchHistory, true);
    panes.setCoin('BTC');
    await flush();
    await panes.refresh();
    expect(fetchHistory).not.toHaveBeenCalled();
  });
});
