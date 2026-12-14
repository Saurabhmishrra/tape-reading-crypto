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
  it('keeps older local data and an observed spot leg across a new perp-only archive', () => {
    const local = CvdSeries.fromJSON({ bucketMs: 5000, keys: [T, T + 5000, T + 10000],
      perp: [10, 20, 30], spot: [-1, -2, -3], coverage: [65, 65, 65], end: T + 15000 });
    const server = series(T + 5000, 1, 100);
    const merged = CvdSeries.stitch(server, local);
    expect(merged.toJSON().perp).toEqual([10, 100, 30]);
    expect(merged.toJSON().spot).toEqual([-1, -2, -3]);
    expect(merged.toJSON().coverage).toEqual([65, 65, 65]);
    expect(CvdSeries.stitch(server, merged).toJSON()).toEqual(merged.toJSON());
  });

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

  it('a server end in the future is clamped to now', () => {
    const server = series(T, 10, 100);
    server.addLanes(chunk(T + 50_000, 20, 1), kinds);
    const out = CvdSeries.stitch(server, new CvdSeries(), T + 20_000);
    expect(out.endT()).toBe(T + 20_000);
    expect(lastV(out)).toBeCloseTo(400, 3);
  });

  it('a local hole break at key X is not copied; a first local key 60 s after X still gets one', () => {
    const server = series(T, 10, 100); // X = T+50000
    const local = series(T, 1, 0);
    local.addLanes(chunk(T + 50_000, 20, 7), kinds); // 45 s hole: break at T+50000 == X
    expect((local.toJSON() as { breaks: number[] }).breaks).toEqual([T + 50_000]);
    const out = CvdSeries.stitch(server, local);
    expect((out.toJSON() as { breaks: number[] }).breaks).toEqual([]);
    const far = CvdSeries.stitch(server, series(T + 110_000, 1, 7));
    expect((far.toJSON() as { breaks: number[] }).breaks).toEqual([T + 110_000]);
  });

  it('stitching an already stitched series again keeps the totals', () => {
    const server = series(T, 10, 100);
    const local = series(T + 50_000, 4, 7);
    const once = CvdSeries.stitch(server, local);
    const twice = CvdSeries.stitch(server, once);
    expect(lastV(twice)).toBeCloseTo(1000 + 28, 3);
    expect(twice.endT()).toBe(once.endT());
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
    const stack = mountPaneStack(cell, 2);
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

  it('a rejected fetch keeps local data and retries with backoff 5 s, 10 s, 20 s', async () => {
    const fetchHistory = vi.fn(async () => { throw new Error('down'); });
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    panes.ingest('BTC', chunk(T, 20, 1));
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4999); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(20_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(40_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(60_000); await flush(); // capped at 60 s from here on
    expect(fetchHistory).toHaveBeenCalledTimes(6);
    expect(panes.series().firstT()).toBe(T);
  });

  it('wake: the first fetch fails, a trigger inside the throttle is not lost, backoff retries until the hole is filled', async () => {
    let calls = 0;
    const fetchHistory = vi.fn(async () => {
      calls++;
      if (calls >= 2 && calls < 4) throw new Error('wifi still down');
      return series(T - 600_000, 150, 100); // covers to T+150000
    });
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    panes.ingest('BTC', chunk(T, 20, 1));
    t += 120_000; // asleep
    panes.ingest('BTC', chunk(T + 120_000, 20, 1)); // hole: fetch #2 starts and fails
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    expect(panes.series().lines(0, Infinity).perp.some(p => p === null)).toBe(true);
    void panes.refresh(); // the visibility trigger lands inside the throttle: it must stay owed
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000); await flush(); // #3 fails
    expect(fetchHistory).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(10_000); await flush(); // #4 succeeds
    expect(fetchHistory).toHaveBeenCalledTimes(4);
    expect(panes.series().lines(0, Infinity).perp.some(p => p === null)).toBe(false);
    expect(panes.series().firstT()).toBe(T - 600_000);
    expect(lastV(panes.series())).toBeCloseTo(144 * 100 + 20, 3);
    vi.advanceTimersByTime(30_000); await flush(); // no more retries before the follow-up
    expect(fetchHistory).toHaveBeenCalledTimes(4);
  });

  it('a hole-caused stitch is followed by one more fetch 45 s later, and no further', async () => {
    const fetchHistory = vi.fn(async () => series(T - 600_000, 150, 100));
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    panes.ingest('BTC', chunk(T, 20, 1));
    t += 120_000;
    panes.ingest('BTC', chunk(T + 120_000, 20, 1));
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(44_999); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(120_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(3);
  });

  it('a stitch over an already stitched series keeps the totals and is saved to IndexedDB', async () => {
    const first = T - 600_000;
    const fetchHistory = vi.fn(async () => series(first, 150, 100));
    const { panes } = mount(fetchHistory);
    t = T + 200_000; // past the server end, so the stitch is not clamped
    panes.setCoin('BTC');
    await flush();
    const total1 = lastV(panes.series());
    t += 11_000;
    await panes.refresh();
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    expect(lastV(panes.series())).toBeCloseTo(total1, 3);
    const { loadCvd } = await import('../src/data/cvdStore');
    const saved = await loadCvd('BTC');
    expect(saved?.firstT()).toBe(first);
    expect(lastV(saved!)).toBeCloseTo(total1, 3);
  });

  it('a null reply clears the owed fetch and never retries', async () => {
    const fetchHistory = vi.fn(async () => null);
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    vi.advanceTimersByTime(300_000 - 1); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
  });

  it('a coin switch cancels the backoff timer', async () => {
    const fetchHistory = vi.fn(async (c: string) => { if (c === 'BTC') throw new Error('down'); return null; });
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    panes.setCoin('ETH');
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(250_000); await flush();
    expect(fetchHistory.mock.calls.filter(c => c[0] === 'BTC')).toHaveLength(1);
    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it('an online event triggers a fetch', async () => {
    const fetchHistory = vi.fn(async () => series(T - 600_000, 10, 100));
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    t += 11_000;
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it('refreshes every 5 minutes while visible and not while hidden', async () => {
    const fetchHistory = vi.fn(async () => series(T - 600_000, 10, 100));
    const { panes } = mount(fetchHistory);
    panes.setCoin('BTC');
    await flush();
    let state = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    t += 300_000;
    vi.advanceTimersByTime(300_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    state = 'visible';
    t += 300_000;
    vi.advanceTimersByTime(300_000); await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  it('the title counts from the view start when history covers it, else from the first data time', async () => {
    const covering = vi.fn(async () => series(T - 7_200_000, 10, 100));
    const a = mount(covering);
    a.panes.setCoin('BTC');
    await flush(); await flush();
    expect(a.stack.slots[0]!.title.textContent).toContain(`net since ${istHm(T - 3_600_000)}`);
    document.body.innerHTML = '';
    const later = vi.fn(async () => series(T - 600_000, 10, 100));
    const b = mount(later);
    b.panes.setCoin('ETH');
    await flush(); await flush();
    expect(b.stack.slots[0]!.title.textContent).toContain(`CVD · spot vs perp · net since ${istHm(T - 600_000)}`);
  });

  it('netSince re-bases to the point at or just before the view start and keeps breaks', async () => {
    const { netSince } = await import('../src/ui/panes/cvdPanes');
    const pts = [{ t: 1000, v: 50 }, { t: 2000, v: 70 }, null, { t: 3000, v: 90 }];
    const out = netSince(pts, 2500);
    expect(out).toEqual([{ t: 1000, v: -20 }, { t: 2000, v: 0 }, null, { t: 3000, v: 20 }]);
    expect(netSince(pts, 0)[0]).toEqual({ t: 1000, v: 0 }); // history starts after the view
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
