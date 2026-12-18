import { marketFor } from '../../data/markets';
import { VENUES } from '../../config';
import { CvdSeries, GAP_MS, type CvdPoint } from '../../data/cvd';
import { fetchSharedCvd } from '../../data/sharedCvd';
import { hasArchive } from '../../data/sharedDepth';
import { loadCvd, saveCvd } from '../../data/cvdStore';
import { fmtUsd } from '../../util/format';
import { currentHover, onHover } from '../crosshair';
import { istHm, type MapViewDetail } from '../map/renderer';
import { PHONE_QUERY } from '../phone';
import { PALETTE } from '../map/palette';
import { drawPane, type PaneSeries, type PaneSpec } from './pane';
import type { PaneStack } from './stack';

export type LanesChunk = { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array };
export interface CvdPanes {
  simulate(data: import('../../dev/demoFlow').DemoFlow): void;

  /** Save the coin we hold, then start `coin` from its saved series (or empty). */
  setCoin(coin: string): void;
  /** Add a lanes chunk; one for another coin than the one we hold is ignored. */
  ingest(coin: string, m: LanesChunk): void;
  series(): CvdSeries;
  /** Resolves when the saved series for the current coin has been applied (or found missing). */
  ready(): Promise<void>;
  /** Fetch the server history again (tab became visible); it stays pending until a fetch succeeds. */
  refresh(): Promise<void>;
}

const SAVE_EVERY_MS = 30_000;
const FETCH_MIN_GAP_MS = 10_000;
const BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000]; // then every 60 s
const FOLLOW_UP_MS = 45_000; // the page's own sockets need a few seconds to come back after a wake
const PERIODIC_MS = 5 * 60_000;
const signed = (v: number) => `${v >= 0 ? '+' : ''}${fmtUsd(v)}`;
const COMBINED_TITLE = 'CVD · spot vs perp';
const COMBINED_HINT = 'Both lines start at zero at the left edge. Each is scaled to its own range in view so you can compare timing; the numbers are real dollars. Venue counts show trades observed per five-second bucket. A gap means no trades were observed for that side.';
const KINDS = VENUES.map(v => v.kind);

/**
 * For drawing only: each point divided by the largest |value| among points with t in [t0, t1] (0 stays 0), so a series always spans [-1, 1]
 * whatever its size. `real` keeps the dollars for the legend and the gutter tag.
 */
export function scaled(real: CvdPoint[], t0 = -Infinity, t1 = Infinity): { points: PaneSeries['points']; real: PaneSeries['points'] } {
  let m = 0;
  for (const p of real) if (p && p.t >= t0 && p.t <= t1) m = Math.max(m, Math.abs(p.v));
  return { points: real.map(p => (p ? { t: p.t, v: m === 0 ? 0 : p.v / m } : null)), real };
}

/**
 * Net flow since the left edge of the view: every point minus the cumulative value at the first plotted point (the
 * last one at or before `t0`, else the first data point). Breaks stay breaks and the level carries across them.
 */
export function netSince(points: CvdPoint[], t0: number): CvdPoint[] {
  let base: number | null = null;
  for (const p of points) {
    if (!p) continue;
    if (base === null) base = p.v; // history starts later than the view
    if (p.t <= t0) base = p.v; else break;
  }
  if (base === null) return points;
  const b = base;
  return points.map(p => (p ? { t: p.t, v: p.v - b } : null));
}

/** Fills the first slot of the stack with the combined spot-vs-perp CVD pane. */
export function mountCvdPanes(stack: PaneStack, opts: { demo: boolean; now?: () => number; fetchHistory?: (coin: string) => Promise<CvdSeries | null> }): CvdPanes {
  const now = opts.now ?? Date.now;
  const fetchHistory = opts.fetchHistory ?? ((c: string) => fetchSharedCvd(c));
  let coin = '';
  let series = new CvdSeries();
  let loading: Promise<void> = Promise.resolve();
  let pending: LanesChunk[] | null = null; // chunks that arrived while the saved series loads
  let token = 0; // bumps on every coin switch; a load for an older one is dropped
  let lastSave = 0;
  let view: MapViewDetail | null = stack.view();
  let frame = 0;
  let inFlight = false;
  let lastFetch = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null; // backoff / throttle retry
  let followTimer: ReturnType<typeof setTimeout> | null = null;
  let wanted = false; // a fetch is owed: set by any trigger, cleared only by a successful stitch (or a null reply)
  let wantFollow = false; // the owed fetch was caused by a hole, refresh or online: follow it up once
  let wantSeq = 0; // bumps on every trigger, so one that lands during a fetch is not cleared by it
  let attempt = 0; // consecutive failures, indexes BACKOFF_MS

  const phone = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;
  const hoverT = () => (phone?.matches ? null : currentHover()?.t ?? null);

  let demo: import('../../dev/demoFlow').DemoFlow | undefined;
  function spec(v: MapViewDetail): PaneSpec {
    const base = {
      format: signed, zero: true, legend: true, ticks: false, seriesTags: true, includeZero: true, hint: COMBINED_HINT,
    } as const;
    if (opts.demo && demo) {
      const simulated = (points: { t: number; v: number }[], label: string, color: string) => {
        const first = points.find(p => p.t >= v.t0)?.v ?? 0;
        return { label, color, points: points.map(p => ({ t: p.t, v: p.v - first })) };
      };
      return { ...base, title: 'CVD · simulated', series: [
        simulated(demo.perp, 'Perp', PALETTE.text), simulated(demo.spot, 'Spot', PALETTE.spot)] };
    }
    if (opts.demo) return { ...base, title: COMBINED_TITLE, note: 'No data in demo', series: [{ points: [] }] };
    const first = series.firstT();
    const compact = phone?.matches;
    const title = compact ? 'CVD' : COMBINED_TITLE;
    const lines = series.lines(v.t0, v.t1, now());
    const line = (kind: 'perp' | 'spot', label: string, color: string): PaneSeries => {
      const market = marketFor(coin);
      if (market && !VENUES.some(v => v.kind === kind && market.feeds[v.id])) {
        return { label, color, points: [], missing: 'not listed' };
      }
      const real = netSince(lines[kind], v.t0);
      return { label, color, ...scaled(real, v.t0, v.t1), markIsolated: true, step: series.bucketMs };
    };
    const mask = series.coverageAt(hoverT(), now());
    const count = (kind: 'perp' | 'spot') => VENUES.filter((v, i) => v.kind === kind && ((mask ?? 0) & (1 << i))).length;
    const note = mask === undefined ? undefined : mask === null ? 'Coverage unrecorded' : `${count('perp')} perp · ${count('spot')} spot venues traded`;
    return {
      ...base, note: compact ? undefined : note,
      title: first === null ? title : `${title} · net since ${istHm(Math.max(v.t0, first))}`,
      series: [line('perp', 'Perp', PALETTE.text), line('spot', 'Spot', PALETTE.spot)],
    };
  }

  function paint() {
    frame = 0;
    const v = view ?? stack.view();
    if (!v) return;
    const t = hoverT();
    const slot = stack.slots[0];
    if (slot) drawPane(slot, v, spec(v), t);
  }
  const schedule = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(paint) : (paint(), 0);
  };

  function save() {
    if (!coin || opts.demo || series.firstT() === null) return;
    lastSave = now();
    void saveCvd(coin, series);
  }

  function clearTimers() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (followTimer) { clearTimeout(followTimer); followTimer = null; }
  }

  function arm(ms: number) {
    if (timer) clearTimeout(timer);
    const mine = token;
    timer = setTimeout(() => { timer = null; if (mine === token) void fetchServer(true); }, ms);
  }

  /** Something wants fresh server history: it stays owed until a fetch succeeds, however many tries that takes. */
  function trigger(follow: boolean, force = false): Promise<void> {
    if (opts.demo || !coin) return Promise.resolve();
    wanted = true; wantSeq++;
    if (follow) wantFollow = true;
    return fetchServer(force);
  }

  /** One fetch at most in flight, one start per 10 s (a coin switch forces); a held-back or failed one is retried. */
  async function fetchServer(force: boolean): Promise<void> {
    if (opts.demo || !coin || !wanted) return;
    if (inFlight) return; // its end re-arms if anything is still owed
    const sinceStart = now() - lastFetch;
    if (!force && sinceStart < FETCH_MIN_GAP_MS) { if (!timer) arm(FETCH_MIN_GAP_MS - sinceStart); return; }
    const mine = token, mineCoin = coin, seq = wantSeq, follow = wantFollow;
    inFlight = true; lastFetch = now(); wantFollow = false;
    if (timer) { clearTimeout(timer); timer = null; }
    let failed = false;
    try {
      const server = await fetchHistory(mineCoin);
      if (mine !== token) return;
      if (server) {
        series = CvdSeries.stitch(server, series, now());
        attempt = 0;
        if (seq === wantSeq) wanted = false;
        if (follow) {
          if (followTimer) clearTimeout(followTimer);
          followTimer = setTimeout(() => { followTimer = null; if (mine === token) void trigger(false, true); }, FOLLOW_UP_MS);
        }
        schedule();
        save();
      } else { wanted = false; attempt = 0; wantFollow = false; } // not a shared coin: nothing to fetch, never retry
    } catch { failed = true; } finally {
      if (mine === token) inFlight = false;
    }
    if (mine !== token || !wanted) return;
    if (failed) {
      wantFollow = wantFollow || follow;
      arm(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
      attempt++;
    } else arm(FETCH_MIN_GAP_MS); // a trigger landed during this fetch
  }

  function periodic() {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void loading.then(() => trigger(false));
    setTimeout(periodic, PERIODIC_MS);
  }
  if (!opts.demo) setTimeout(periodic, PERIODIC_MS);
  window.addEventListener('online', () => { void loading.then(() => trigger(true)); });

  window.addEventListener('map:view', e => { view = (e as CustomEvent<MapViewDetail>).detail; schedule(); });
  stack.root.addEventListener('panes:change', schedule);
  onHover(schedule);
  window.addEventListener('pagehide', save);

  function add(m: LanesChunk) {
    const end = series.endT();
    if (end !== null && m.t0 - end > GAP_MS && hasArchive(coin)) {
      series.addLanes(m, KINDS);
      void loading.then(() => trigger(true));
    } else series.addLanes(m, KINDS);
    if (now() - lastSave >= SAVE_EVERY_MS) save();
    schedule();
  }

  schedule();
  return {
    simulate(data) { if (opts.demo && data.table.coin === coin) { demo = data; schedule(); } },
    setCoin(next) {
      if (next === coin) return;
      save();
      coin = next;
      series = new CvdSeries();
      token++;
      inFlight = false;
      wanted = false; wantFollow = false; attempt = 0;
      clearTimers();
      if (opts.demo) { pending = null; loading = Promise.resolve(); schedule(); return; }
      const mine = token;
      pending = [];
      lastSave = now();
      loading = loadCvd(next).then(saved => {
        if (mine !== token) return;
        const held = pending ?? [];
        pending = null;
        if (saved) series = saved;
        for (const m of held) series.addLanes(m, KINDS);
        schedule();
      });
      void loading.then(() => { if (mine === token) return trigger(false, true); });
      schedule();
    },
    ingest(from, m) {
      if (opts.demo || from !== coin) return;
      if (pending) { pending.push(m); return; }
      add(m);
    },
    series: () => series,
    ready: () => loading,
    refresh: () => loading.then(() => trigger(true)),
  };
}
