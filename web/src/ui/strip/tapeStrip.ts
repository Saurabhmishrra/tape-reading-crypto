import type { Store } from '../../app/state';
import { fmtUsd } from '../../util/format';
import { hitMark } from '../map/levels';
import { FONT_NUM, FONT_UI, PALETTE } from '../map/palette';
import { NICE_MIN, istHm, niceStep } from '../map/renderer';
import type { MapViewDetail } from '../map/renderer';
import {
  LaneBuffer, barHeight, laneColumns, laneLabels, netFlowColumns, sweepLabelFlags, type StripMode,
} from './laneModel';

const MODE_KEY = 'trc.strip.mode';
const BAND = 30, TOP0 = 40, AXIS_H = 18;

export function loadStripMode(storage: Storage = localStorage): StripMode {
  try { return storage.getItem(MODE_KEY) === 'market' ? 'market' : 'venue'; } catch { return 'venue'; }
}
export function saveStripMode(mode: StripMode, storage: Storage = localStorage): void {
  try { storage.setItem(MODE_KEY, mode); } catch { /* private mode: the choice just does not persist */ }
}

/** Short names for the 69 px right column. */
const shortLabel = (s: string) => s.replace('Hyperliquid', 'HL');

/**
 * The tape strip: prints per venue on the map's own clock. The x mapping comes from the map's
 * `map:view` event, so pan, zoom and range changes move both together.
 */
export class TapeStrip {
  /** The mode on screen. On the phone it can differ from `user`, the choice that is saved. */
  mode: StripMode;
  private user: StripMode;
  private forced: StripMode | null = null;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly buf = new LaneBuffer();
  private view: MapViewDetail | null = null;
  private raf = 0;
  private paused = false;
  private lastPrune = 0;
  private readonly offs: (() => void)[] = [];
  private readonly listeners = new Set<(mode: StripMode) => void>();

  constructor(private readonly canvas: HTMLCanvasElement, private readonly store: Store, private readonly storage: Storage = localStorage) {
    this.ctx = canvas.getContext('2d');
    this.mode = this.user = loadStripMode(storage);
    const onView = (e: Event) => { this.view = (e as CustomEvent<MapViewDetail>).detail; this.schedule(); };
    window.addEventListener('map:view', onView);
    this.offs.push(() => window.removeEventListener('map:view', onView));
    this.offs.push(store.on('lanes', m => { if (m && m.coin === store.get().coin) { this.buf.append(m); this.schedule(); } }));
    this.offs.push(store.on('epoch', () => { this.buf.clear(); this.schedule(); }));
    for (const key of ['sweeps', 'hits', 'gradedLevels'] as const) this.offs.push(store.on(key, () => this.schedule()));
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.schedule());
      ro.observe(canvas);
      this.offs.push(() => ro.disconnect());
    }
  }

  bufferedBuckets(): number { return this.buf.size(); }

  onMode(fn: (mode: StripMode) => void): void { this.listeners.add(fn); }

  setMode(mode: StripMode): void {
    if (mode === this.user) return;
    this.user = mode;
    saveStripMode(mode, this.storage);
    if (this.forced) return; // shown again when the force ends
    this.show(mode);
  }

  /** Shows `mode` without saving it (the phone's two lanes); null returns to the user's last choice. */
  forceMode(mode: StripMode | null): void {
    this.forced = mode;
    this.show(mode ?? this.user);
  }

  private show(mode: StripMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    for (const fn of this.listeners) fn(mode);
    this.schedule();
  }

  /** No drawing while hidden; one redraw when the tab comes back. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) { cancelAnimationFrame(this.raf); this.raf = 0; } else this.schedule();
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const off of this.offs.splice(0)) off();
  }

  private schedule(): void {
    if (this.paused || this.raf || !this.ctx) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
  }

  private draw(): void {
    const g = this.ctx, v = this.view;
    if (!g || !v || this.paused) return;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    const dpr = window.innerWidth < 768 ? 1 : window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const now = Date.now();
    if (now - this.lastPrune > 10_000) { this.buf.prune(now); this.lastPrune = now; }

    const { store } = this;
    const pl = v.plotLeft, pw = v.plotWidth, span = v.t1 - v.t0;
    const colX = pl + pw + 5;
    const view = { t0: v.t0, t1: v.t1 };
    const cols = laneColumns(this.buf, view, pw, this.mode);
    const lanes = cols.buy.length, labels = laneLabels(this.mode);
    const laneH = (h - TOP0 - BAND - AXIS_H) / lanes;
    const ly = (i: number) => TOP0 + BAND + i * laneH;
    const bottom = ly(lanes);
    const X = (t: number) => pl + (t - v.t0) / span * pw;

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.setLineDash([]); g.globalAlpha = 1; g.textAlign = 'left'; g.textBaseline = 'middle'; g.lineWidth = 1;
    g.fillStyle = PALETTE.deck;
    g.fillRect(0, 0, w, h);

    // Net taker flow: cumulative buy minus sell over the window
    const flow = netFlowColumns(cols);
    let lo = 0, hi = 0;
    for (const f of flow) { if (f < lo) lo = f; if (f > hi) hi = f; }
    const range = Math.max(1, hi - lo);
    const yb = (f: number) => TOP0 + BAND - 4 - (f - lo) / range * (BAND - 8);
    const y0 = Math.round(yb(0)) + 0.5;
    g.strokeStyle = PALETTE.rule2;
    g.beginPath(); g.moveTo(pl, y0); g.lineTo(pl + pw, y0); g.stroke();
    // First and last columns that hold data: the line starts where the tape does
    let first = -1, last = -1;
    for (let i = 0; i < flow.length; i++) {
      let any = false;
      for (let l = 0; l < lanes; l++) if (cols.buy[l]![i] || cols.sell[l]![i]) { any = true; break; }
      if (any) { if (first < 0) first = i; last = i; }
    }
    if (first >= 0) {
      g.strokeStyle = PALETTE.text; g.globalAlpha = 0.8; g.lineWidth = 1.4;
      g.beginPath();
      for (let i = first; i <= last; i++) {
        const x = pl + i + 0.5, y = yb(flow[i]!);
        if (i === first) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      g.globalAlpha = 1; g.lineWidth = 1;
    }
    g.font = `11px ${FONT_UI}`; g.fillStyle = PALETTE.muted;
    // two lines: the right column is about 69 px wide
    g.fillText('Net taker', colX, TOP0 + BAND / 2 - 6);
    g.fillText('flow', colX, TOP0 + BAND / 2 + 6);

    // Lanes: shading, names, separators
    for (let i = 0; i < lanes; i++) {
      g.fillStyle = i % 2 ? 'rgba(255,255,255,.012)' : 'rgba(0,0,0,0)';
      g.fillRect(pl, ly(i), pw, laneH);
      g.fillStyle = PALETTE.muted; g.font = `${lanes > 6 ? 9.5 : 11}px ${FONT_UI}`;
      g.fillText(this.mode === 'market' ? labels[i]! : shortLabel(labels[i]!), colX, ly(i) + laneH / 2);
      g.strokeStyle = PALETTE.rule;
      const y = Math.round(ly(i)) + 0.5;
      g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke();
    }

    // Bars: buy rises from the lane centre, sell falls
    const nx = Math.ceil(pw);
    for (let i = 0; i < lanes; i++) {
      const cy = ly(i) + laneH / 2, mx = laneH / 2 - 1.5;
      for (let k = 0; k < 2; k++) {
        const a = (k ? cols.sell : cols.buy)[i]!;
        g.fillStyle = k ? PALETTE.sell : PALETTE.buy;
        for (let c = 0; c < nx; c++) {
          if (!a[c]) continue;
          const hh = barHeight(a[c]!, mx);
          g.globalAlpha = Math.min(1, 0.45 + hh / mx * 0.55);
          if (k) g.fillRect(pl + c, cy, 1, hh); else g.fillRect(pl + c, cy - hh, 1, hh);
        }
      }
      g.globalAlpha = 0.25; g.fillStyle = PALETTE.muted; g.fillRect(pl, cy, pw, 0.5);
    }
    g.globalAlpha = 1;

    // Sweeps: one rule per visible sweep, labelled when 52 px clear of the last label
    const sweeps = store.get().sweeps.filter(s => s.t >= v.t0 && s.t < v.t1);
    const sx = sweeps.map(s => Math.round(X(s.t)) + 0.5);
    const flags = sweepLabelFlags(sx);
    sweeps.forEach((s, i) => {
      const color = s.side === 'buy' ? PALETTE.buy : PALETTE.sell;
      g.strokeStyle = color; g.globalAlpha = 0.55;
      g.beginPath(); g.moveTo(sx[i]!, TOP0 + BAND); g.lineTo(sx[i]!, bottom); g.stroke();
      g.globalAlpha = 1;
      if (flags[i]) {
        g.font = `500 11px ${FONT_NUM}`; g.fillStyle = color; g.textBaseline = 'alphabetic';
        g.fillText(fmtUsd(s.usd), sx[i]! + 4, TOP0 - 2);
        g.textBaseline = 'middle';
      }
    });

    // Level hits continue the map's hairline down through the strip
    const { hits, gradedLevels } = store.get();
    g.setLineDash([2, 3]);
    for (const hit of hits) {
      if (hit.t < v.t0 || hit.t >= v.t1) continue;
      const mark = hitMark(hit, gradedLevels, now);
      if (!mark) continue;
      const x = Math.round(X(hit.t)) + 0.5;
      g.strokeStyle = mark.color; g.globalAlpha = mark.alpha;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, bottom); g.stroke();
    }
    g.setLineDash([]); g.globalAlpha = 1;

    // IST time axis, shared with the map
    g.fillStyle = PALETTE.faint; g.font = `11px ${FONT_NUM}`; g.textAlign = 'center';
    const stepMs = niceStep(((span) / 60_000) / (pw / 120), NICE_MIN) * 60_000, off = 330 * 60_000;
    for (let t = Math.ceil((v.t0 + off) / stepMs) * stepMs - off; t < v.t1; t += stepMs) {
      g.fillText(istHm(t), X(t), h - AXIS_H / 2);
    }
    g.textAlign = 'left';
    g.fillStyle = PALETTE.rule; g.fillRect(pl + pw, 0, 1, h);
  }
}

const TITLE = `<strong>The tape</strong>, on the map's clock. Buys tick up, sells tick down. Lined-up ticks are one sweep.`;

/** Fills the strip cell: canvas, title and the "By venue / Perp vs spot" switch. */
export function mountTapeStrip(cell: HTMLElement, store: Store): TapeStrip {
  cell.innerHTML = `<canvas class="strip-canvas" role="img" aria-label="Tape strip, prints by venue on the same time axis"></canvas>
    <div class="strip-title">${TITLE}</div>
    <div class="seg strip-switch" role="group" aria-label="Tape strip lanes"></div>`;
  const strip = new TapeStrip(cell.querySelector('canvas')!, store);
  const sw = cell.querySelector<HTMLElement>('.strip-switch')!;
  const options: [StripMode, string][] = [['venue', 'By venue'], ['market', 'Perp vs spot']];
  const buttons = options.map(([mode, text]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = text;
    b.addEventListener('click', () => strip.setMode(mode));
    sw.append(b);
    return [mode, b] as const;
  });
  const sync = (mode: StripMode) => { for (const [m, b] of buttons) b.setAttribute('aria-pressed', String(m === mode)); };
  strip.onMode(sync);
  sync(strip.mode);
  return strip;
}
