import { VENUES } from '../../config';
import { CvdSeries, GAP_MS } from '../../data/cvd';
import { fetchSharedCvd } from '../../data/sharedCvd';
import { SHARED_DEPTH_COINS } from '../../data/sharedDepth';
import { loadCvd, saveCvd } from '../../data/cvdStore';
import { fmtUsd } from '../../util/format';
import { currentHover, onHover } from '../crosshair';
import { istHm, type MapViewDetail } from '../map/renderer';
import { PHONE_QUERY } from '../phone';
import { drawPane, type PaneSpec } from './pane';
import type { PaneStack } from './stack';

export type LanesChunk = { t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array };
export interface CvdPanes {
  /** Save the coin we hold, then start `coin` from its saved series (or empty). */
  setCoin(coin: string): void;
  /** Add a lanes chunk; one for another coin than the one we hold is ignored. */
  ingest(coin: string, m: LanesChunk): void;
  series(): CvdSeries;
  /** Resolves when the saved series for the current coin has been applied (or found missing). */
  ready(): Promise<void>;
  /** Fetch the server history again (tab became visible); throttled like every other trigger. */
  refresh(): Promise<void>;
}

const SAVE_EVERY_MS = 30_000;
const FETCH_MIN_GAP_MS = 10_000;
const RETRY_MS = 5_000;
const signed = (v: number) => `${v >= 0 ? '+' : ''}${fmtUsd(v)}`;
const KINDS = VENUES.map(v => v.kind);

/** Fills the first two slots of the stack with the perp and spot CVD panes. */
export function mountCvdPanes(stack: PaneStack, opts: { demo: boolean; now?: () => number; fetchHistory?: (coin: string) => Promise<CvdSeries | null> }): CvdPanes {
  const now = opts.now ?? Date.now;
  const fetchHistory = opts.fetchHistory ?? ((c: string) => fetchSharedCvd(c as never));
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
  let retry: ReturnType<typeof setTimeout> | null = null;

  const phone = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;
  const hoverT = () => (phone?.matches ? null : currentHover()?.t ?? null);

  function spec(kind: 'perp' | 'spot', v: MapViewDetail): PaneSpec {
    const name = kind === 'perp' ? 'Perp CVD' : 'Spot CVD';
    const title = `${name} · all ${kind} venues`;
    if (opts.demo) return { title: name, note: 'No data in demo', format: signed, zero: true, fill: 'signed', series: [{ points: [] }] };
    const first = series.firstT();
    const lines = series.lines(v.t0, v.t1);
    return {
      title: first === null ? title : `${title} since ${istHm(first)}`,
      format: signed, zero: true, fill: 'signed',
      series: [{ points: lines[kind], step: series.bucketMs }],
    };
  }

  function paint() {
    frame = 0;
    const v = view ?? stack.view();
    if (!v) return;
    const t = hoverT();
    (['perp', 'spot'] as const).forEach((kind, i) => {
      const slot = stack.slots[i];
      if (slot) drawPane(slot, v, spec(kind, v), t);
    });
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

  /** One fetch at most in flight, one start per 10 s (a coin switch passes `force`); one retry after 5 s per trigger. */
  async function fetchServer(force: boolean, retried = false): Promise<void> {
    if (opts.demo || !coin) return;
    if (!force && (inFlight || now() - lastFetch < FETCH_MIN_GAP_MS)) return;
    const mine = token, mineCoin = coin;
    inFlight = true; lastFetch = now();
    if (!retried && retry) { clearTimeout(retry); retry = null; }
    let failed = false;
    try {
      const server = await fetchHistory(mineCoin);
      if (mine !== token) return;
      if (server) {
        series = CvdSeries.stitch(server, series);
        schedule();
        save();
      } else failed = true;
    } catch { failed = true; } finally {
      if (mine === token) inFlight = false;
    }
    if (failed && !retried && mine === token) {
      retry = setTimeout(() => { retry = null; if (mine === token) void fetchServer(true, true); }, RETRY_MS);
    }
  }

  window.addEventListener('map:view', e => { view = (e as CustomEvent<MapViewDetail>).detail; schedule(); });
  stack.root.addEventListener('panes:change', schedule);
  onHover(schedule);
  window.addEventListener('pagehide', save);

  function add(m: LanesChunk) {
    const end = series.endT();
    if (end !== null && m.t0 - end > GAP_MS && (SHARED_DEPTH_COINS as readonly string[]).includes(coin)) {
      series.addLanes(m, KINDS);
      void loading.then(() => fetchServer(false));
    } else series.addLanes(m, KINDS);
    if (now() - lastSave >= SAVE_EVERY_MS) save();
    schedule();
  }

  schedule();
  return {
    setCoin(next) {
      if (next === coin) return;
      save();
      coin = next;
      series = new CvdSeries();
      token++;
      inFlight = false;
      if (retry) { clearTimeout(retry); retry = null; }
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
      void loading.then(() => { if (mine === token) return fetchServer(true); });
      schedule();
    },
    ingest(from, m) {
      if (opts.demo || from !== coin) return;
      if (pending) { pending.push(m); return; }
      add(m);
    },
    series: () => series,
    ready: () => loading,
    refresh: () => loading.then(() => fetchServer(false)),
  };
}
