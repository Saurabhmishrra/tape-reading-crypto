// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VENUES } from '../src/config';
import { CvdSeries } from '../src/data/cvd';
import { loadCvd, saveCvd } from '../src/data/cvdStore';
import { mountCvdPanes } from '../src/ui/panes/cvdPanes';
import { mountPaneStack } from '../src/ui/panes/stack';
import { istHm } from '../src/ui/map/renderer';

const kinds = VENUES.map(v => v.kind);
const K = kinds.length;
const T = 1_700_000_000_000 - (1_700_000_000_000 % 5000);

/** One lanes chunk of `n` 250 ms buckets from `t0`; `fill(i, venueIndex)` gives [buy, sell]. */
function chunk(t0: number, n: number, fill: (i: number, v: number) => [number, number]) {
  const buy = new Float32Array(n * K), sell = new Float32Array(n * K);
  for (let i = 0; i < n; i++) for (let v = 0; v < K; v++) { [buy[i * K + v]!, sell[i * K + v]!] = fill(i, v); }
  return { t0, dt: 250, n, buy, sell };
}
const last = <T,>(a: T[]) => a[a.length - 1];

describe('CvdSeries', () => {
  it('preserves measured flat flow and breaks only sides without observed trades, including after restore', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, (_, v) => v === 0 || v === 6 ? [2, 2] : [0, 0]), kinds);
    s.addLanes(chunk(T + 5000, 20, (_, v) => v === 0 ? [1, 0] : [0, 0]), kinds);
    s.addLanes(chunk(T + 10_000, 20, () => [0, 0]), kinds);
    const restored = CvdSeries.stitch(CvdSeries.fromJSON(s.toJSON()), new CvdSeries(), T + 15_000);
    expect(restored.lines(0, Infinity).spot).toEqual([{ t: T + 5000, v: 0 }, null, null]);
    expect(restored.lines(0, Infinity).perp).toEqual([{ t: T + 5000, v: 0 }, { t: T + 10_000, v: 20 }, null]);
    expect(restored.toJSON().coverage).toEqual([65, 1, 0]);
  });

  it('a newest bucket still empty (its first 250 ms chunk had no trades) does not blank the live reading', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, (_, v) => v === 0 || v === 6 ? [2, 1] : [0, 0]), kinds);
    s.addLanes(chunk(T + 5000, 1, () => [0, 0]), kinds); // the next bucket has just opened
    const { perp, spot } = s.lines(T - 60_000, T + 60_000, T + 5300);
    expect(last(perp)).toEqual({ t: T + 5000, v: 20 });
    expect(last(spot)).toEqual({ t: T + 5000, v: 20 });
    expect(s.coverageAt(null, T + 5300)).toBe(65); // the bucket that held data, not 0
    // a crosshair reading at the open bucket stays exact, and a finished empty bucket is still a gap
    expect(s.coverageAt(T + 5250)).toBe(0);
    s.addLanes(chunk(T + 5250, 19, () => [0, 0]), kinds);
    expect(last(s.lines(T - 60_000, T + 60_000, T + 10_300).perp)).toBeNull();
  });

  it('a partial newest bucket with perp trades and none on spot keeps spot at its last value, until lanes stop', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, (_, v) => v === 0 || v === 6 ? [2, 1] : [0, 0]), kinds); // complete: both sides traded
    s.addLanes(chunk(T + 5000, 4, (_, v) => v === 0 ? [3, 0] : [0, 0]), kinds); // 1 s in: perp only
    const live = T + 6000;
    const { perp, spot } = s.lines(T - 60_000, T + 60_000, live);
    expect(last(perp)).toEqual({ t: T + 10_000, v: 32 }); // new perp reading
    expect(last(spot)).toEqual({ t: T + 5000, v: 20 }); // spot keeps its last real value
    expect(s.coverageAt(null, live)).toBe(65); // the note reads the complete bucket
    expect(s.coverageAt(T + 5500, live)).toBe(1); // the crosshair is exact
    // feeds stop: 20 s later the partial bucket counts as finished, so spot goes blank and the note shows it
    const later = T + 25_000;
    expect(last(s.lines(T - 60_000, T + 60_000, later).spot)).toBeNull();
    expect(s.coverageAt(null, later)).toBe(1);
  });

  it('the partial bucket is handled per side: spot-only data keeps perp at its last value', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, (_, v) => v === 0 || v === 6 ? [2, 1] : [0, 0]), kinds);
    s.addLanes(chunk(T + 5000, 4, (_, v) => v === 6 ? [0, 5] : [0, 0]), kinds);
    const { perp, spot } = s.lines(T - 60_000, T + 60_000, T + 6000);
    expect(last(spot)).toEqual({ t: T + 10_000, v: 20 - 20 });
    expect(last(perp)).toEqual({ t: T + 5000, v: 20 });
    expect(s.coverageAt(null, T + 6000)).toBe(65);
  });

  it('after a real hole the new empty bucket blanks values and the note does not look back across the break', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, (_, v) => v === 0 || v === 6 ? [2, 1] : [0, 0]), kinds);
    s.addLanes(chunk(T + 60_000, 1, () => [0, 0]), kinds); // 55 s later: a break, the bucket is still empty
    const now = T + 60_300;
    const { perp, spot } = s.lines(T - 60_000, T + 120_000, now);
    expect(last(perp)).toBeNull();
    expect(last(spot)).toBeNull();
    expect(s.coverageAt(null, now)).toBe(0); // only the new bucket, not the pre-outage 65
  });

  it('perp and spot CVD sum lanes by venue kind', () => {
    const s = new CvdSeries();
    // venue 0 (perp): buy 100 sell 40; venue 1 (perp): buy 10 sell 30; venue 6 (spot): buy 5 sell 25; venue 9 (spot): buy 50 sell 0
    s.addLanes(chunk(T, 4, (i, v) => v === 0 ? [100, 40] : v === 1 ? [10, 30] : v === 6 ? [5, 25] : v === 9 ? [50, 0] : [0, 0]), kinds);
    const { perp, spot } = s.lines(T - 60_000, T + 60_000);
    expect(last(perp)!.v).toBe(4 * ((100 - 40) + (10 - 30)));
    expect(last(spot)!.v).toBe(4 * ((5 - 25) + (50 - 0)));
  });

  it('buckets are 5 s and older than 8 h are pruned; the line re-bases at the first kept bucket', () => {
    const s = new CvdSeries();
    expect(s.lines(0, Infinity).perp).toEqual([]);
    s.addLanes(chunk(T, 20, () => [10, 0]), kinds); // 20 x 250 ms = 5 s = exactly one bucket
    s.addLanes(chunk(T + 5000, 20, () => [10, 0]), kinds);
    const early = s.lines(0, Infinity).perp;
    expect(early.map(p => p!.t)).toEqual([T + 5000, T + 10_000]);
    expect(early[0]!.v).toBe(20 * 10 * 6);
    // 8 h and a bit later: the first two buckets fall out and the line starts again from zero.
    const later = T + 8 * 3_600_000 + 10_000;
    s.addLanes(chunk(later, 20, () => [0, 10]), kinds);
    const kept = s.lines(0, Infinity).perp;
    expect(kept).toHaveLength(1);
    expect(kept[0]!.v).toBe(-20 * 10 * 6);
    expect(s.firstT()).toBe(later);
  });

  it('no lanes coverage for more than 15 s draws a break and keeps the level', () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, () => [10, 0]), kinds);
    s.addLanes(chunk(T + 5000, 20, () => [10, 0]), kinds);
    const level = last(s.lines(0, Infinity).perp)!.v;
    s.addLanes(chunk(T + 30_000, 20, () => [10, 0]), kinds);
    const pts = s.lines(0, Infinity).perp;
    const hole = pts.indexOf(null);
    expect(hole).toBe(2);
    expect(pts[hole + 1]!.v).toBe(level + 20 * 10 * 6);
    // 15 s or less is still one line
    const t = new CvdSeries();
    t.addLanes(chunk(T, 20, () => [10, 0]), kinds);
    t.addLanes(chunk(T + 5000 + 15_000, 20, () => [10, 0]), kinds);
    expect(t.lines(0, Infinity).perp).not.toContain(null);
  });

  it('a 3-minute hidden gap breaks the line', () => {
    const s = new CvdSeries();
    for (let k = 0; k < 4; k++) s.addLanes(chunk(T + k * 1000, 4, () => [1, 0]), kinds);
    for (let k = 0; k < 4; k++) s.addLanes(chunk(T + 180_000 + 4000 + k * 1000, 4, () => [1, 0]), kinds);
    const pts = s.lines(0, Infinity);
    expect(pts.perp.filter(p => p === null)).toHaveLength(1);
    expect(pts.spot.filter(p => p === null)).toHaveLength(1);
  });

  it('fromJSON(toJSON()) round-trips and firstT() is the first kept bucket', () => {
    const s = new CvdSeries();
    expect(s.firstT()).toBeNull();
    s.addLanes(chunk(T, 20, (i, v) => [v + 1, 0]), kinds);
    s.addLanes(chunk(T + 60_000, 20, (i, v) => [0, v + 1]), kinds);
    expect(s.firstT()).toBe(T);
    const back = CvdSeries.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
    expect(back.lines(0, Infinity)).toEqual(s.lines(0, Infinity));
    expect(back.firstT()).toBe(T);
    expect(CvdSeries.fromJSON({ nonsense: true }).firstT()).toBeNull();
    expect(CvdSeries.fromJSON(null).firstT()).toBeNull();
    // a restored series keeps the gap rule: new flow after a long wait starts a new segment
    back.addLanes(chunk(T + 600_000, 20, () => [1, 0]), kinds);
    expect(back.lines(0, Infinity).perp).toContain(null);
  });

  it('keeps only points inside the asked window plus the neighbours that carry the line to its edges', () => {
    const s = new CvdSeries();
    for (let k = 0; k < 10; k++) s.addLanes(chunk(T + k * 5000, 20, () => [1, 0]), kinds);
    const pts = s.lines(T + 20_000, T + 30_000).perp;
    expect(pts.length).toBeLessThan(10);
    expect(pts[0]!.t).toBeLessThanOrEqual(T + 25_000);
    expect(last(pts)!.t).toBeGreaterThanOrEqual(T + 30_000);
  });
});

describe('cvdStore', () => {
  it('saves a series per coin and loads it back; an unknown coin is null', async () => {
    const s = new CvdSeries();
    s.addLanes(chunk(T, 20, () => [3, 1]), kinds);
    await saveCvd('BTC', s);
    const back = await loadCvd('BTC');
    expect(back!.lines(0, Infinity)).toEqual(s.lines(0, Infinity));
    expect(await loadCvd('NEVER-SAVED')).toBeNull();
  });

  it('without IndexedDB it resolves null and does not throw', async () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      expect(await loadCvd('SOL')).toBeNull();
      await expect(saveCvd('SOL', new CvdSeries())).resolves.toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('CVD panes', () => {
  let frames: Array<() => void> = [];
  const flush = () => { const run = frames; frames = []; for (const f of run) f(); };
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const fn: any = new Proxy(function () {}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : fn), apply: () => fn });
    HTMLCanvasElement.prototype.getContext = (() => fn) as never;
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

  function mount(demo = false) {
    const cell = document.createElement('section');
    cell.getBoundingClientRect = () => ({ left: 0, top: 0, right: 980, bottom: 300, width: 980, height: 300, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.append(cell);
    const stack = mountPaneStack(cell, 2);
    const panes = mountCvdPanes(stack, { demo });
    window.dispatchEvent(new CustomEvent('map:view', { detail: { t0: T - 60_000, t1: T + 60_000, plotLeft: 0, plotWidth: 900 } }));
    flush();
    return { stack, panes };
  }
  const total = (panes: ReturnType<typeof mountCvdPanes>) => last(panes.series().lines(0, Infinity).perp)?.v ?? 0;

  it('chunks for another coin are dropped', async () => {
    const { panes } = mount();
    panes.setCoin('ABTC');
    await panes.ready();
    panes.ingest('ABTC', chunk(T, 20, () => [10, 0]));
    const before = total(panes);
    expect(before).toBeGreaterThan(0);
    panes.setCoin('AETH');
    panes.ingest('ABTC', chunk(T + 5000, 20, () => [999, 0])); // an old-coin chunk arriving after the switch
    await panes.ready();
    expect(total(panes)).toBe(0);
    panes.ingest('AETH', chunk(T + 5000, 20, () => [1, 0]));
    panes.ingest('ABTC', chunk(T + 10_000, 20, () => [999, 0]));
    expect(total(panes)).toBe(20 * 6);
  });

  it("a coin switch restores that coin's saved series or starts empty", async () => {
    const { panes } = mount();
    panes.setCoin('BBTC');
    await panes.ready();
    panes.ingest('BBTC', chunk(T, 20, () => [10, 0]));
    const btc = total(panes);
    panes.setCoin('BETH'); // saves BTC, ETH has nothing
    await panes.ready();
    expect(total(panes)).toBe(0);
    panes.ingest('BETH', chunk(T + 5000, 20, () => [2, 0]));
    panes.setCoin('BBTC');
    await panes.ready();
    expect(total(panes)).toBe(btc);
    panes.setCoin('BETH');
    await panes.ready();
    expect(total(panes)).toBe(20 * 2 * 6);
  });

  it('chunks that arrive while the saved series loads are kept after it', async () => {
    const { panes } = mount();
    panes.setCoin('SOL');
    await panes.ready();
    panes.ingest('SOL', chunk(T, 20, () => [10, 0]));
    panes.setCoin('XRP');
    await panes.ready();
    panes.setCoin('SOL');
    panes.ingest('SOL', chunk(T + 5000, 20, () => [1, 0])); // before the load resolves
    await panes.ready();
    expect(total(panes)).toBe(20 * 10 * 6 + 20 * 6);
  });

  it('titles read "all perp venues · net since HH:MM" and show the signed value at the hover time', async () => {
    const { stack, panes } = mount();
    panes.setCoin('DBTC');
    await panes.ready();
    panes.ingest('DBTC', chunk(T, 20, () => [10, 0]));
    panes.ingest('DBTC', chunk(T + 5000, 20, () => [0, 30]));
    flush();
    const since = istHm(T);
    expect(stack.slots[0]!.title.textContent).toContain(`CVD · spot vs perp · net since ${since}`);
    // perp: +1200 then -2400; re-based on the first plotted point (+1200) the latest is -3600 => −$4K
    expect(stack.slots[0]!.title.textContent).toContain('Perp −$4K');
    // spot: only the second chunk sells, so it ends negative
    expect(stack.slots[0]!.title.textContent).toMatch(/Spot −\$/);
    // hovering inside the first bucket shows the re-based start, zero
    const { setHover } = await import('../src/ui/crosshair');
    setHover({ t: T + 2000, source: 'pane' });
    flush();
    expect(stack.slots[0]!.title.textContent).toContain('Perp +$0');
    setHover(null);
    flush();
    expect(stack.slots[0]!.title.textContent).toContain('Perp −$4K');
  });

  it('shows no value, not zero, before the data starts or inside a gap', async () => {
    const { stack, panes } = mount();
    panes.setCoin('EBTC');
    await panes.ready();
    panes.ingest('EBTC', chunk(T, 20, () => [10, 0]));
    panes.ingest('EBTC', chunk(T + 60_000, 20, () => [10, 0])); // lanes missing for ~55 s: a break
    flush();
    const { setHover } = await import('../src/ui/crosshair');
    const value = () => stack.slots[0]!.title.querySelector('.pane-value')?.textContent ?? '';
    expect(value()).not.toBe('');
    setHover({ t: T - 30_000, source: 'pane' });
    flush();
    expect(value()).toBe('');
    expect(stack.slots[0]!.title.textContent).not.toMatch(/\+\$0/);
    setHover({ t: T + 30_000, source: 'pane' });
    flush();
    expect(value()).toBe('');
    setHover({ t: T + 62_000, source: 'pane' }); // second segment: +1200 more than the start
    flush();
    expect(value()).toContain('+$1K');
    setHover(null);
  });

  it('demo mode says there is no data', () => {
    const { stack } = mount(true);
    expect(stack.slots[0]!.title.textContent).toContain('CVD · spot vs perp · No data in demo');
    expect(stack.slots[0]!.title.title).toContain('Both lines start at zero');
  });
});
