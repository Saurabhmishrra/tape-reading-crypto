import type { Candle, GridColumn, Level, Liq, Trade } from '../../types';
import type { Grade } from '../../grade/gradeFor';
import { fmtUsd } from '../../util/format';
import { autoWindow, heatColor } from './heat';
import { pruneBefore, stripGeometry } from './strip';
import { TYPE_NAME, levelStyle } from './levels';
import { FONT_NUM, FONT_UI, PALETTE } from './palette';

export interface View { t0: number; t1: number; p0: number; p1: number }
export type ChartLayer = 'trades' | 'liquidations' | 'levels';
type Plot = { l: number; t: number; w: number; h: number };
export type GradedLevel = Level & { grade: Grade };

const AXIS_W = 69; // price labels, right
const AXIS_H = 26; // time labels, bottom
const MIN_SPAN = 60_000;
const MAX_SPAN = 8 * 3_600_000;
const NICE_MIN = [1, 2, 5, 10, 15, 30, 60, 120, 240];

const istHm = (ms: number) => {
  const d = new Date(ms + 330 * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const niceStep = (target: number, steps: number[]) => steps.find((s) => s >= target) ?? steps[steps.length - 1]!;
const priceStep = (range: number, rows: number) => {
  const raw = range / Math.max(2, rows);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
};

/**
 * Canvas 2D liquidity map. Columns are painted once into an offscreen strip (one pixel per column, one per
 * price bin) and blitted each frame; the main canvas only redraws when something changed.
 */
export class MapRenderer {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;

  private view: View = { t0: 0, t1: 1, p0: 0, p1: 1 };
  private live = true;
  private feedAvailable = false;
  private targetT1: number | null = null;
  private viewSet = false;
  private timeWindow: number;
  private lastPrice = 0;
  private layers: Record<ChartLayer, boolean> = { trades: true, liquidations: true, levels: true };

  private cols: Array<GridColumn | undefined> = [];
  private colT0 = 0;
  private colMs: number;
  private bin = 1;
  private stripTop = 0; // price at the top edge of strip row 0
  private strip: HTMLCanvasElement;
  private sctx: CanvasRenderingContext2D;
  private stripRows = 0;
  private stripCap = 4096; // columns held in the offscreen strip
  private win = { lo: 1e4, hi: 1e7 };
  private winAt = 0;
  private mode: 'size' | 'sides' = 'size';

  private candles: Candle[] = [];
  private prints: Trade[] = [];
  private liqs: Liq[] = [];
  private levels: GradedLevel[] = [];

  private mouse: { x: number; y: number } | null = null;
  private drag: { x: number; y: number; view: View } | null = null;
  private dirty = false;
  private raf = 0;
  private paused = false;

  constructor(private canvas: HTMLCanvasElement, private source: 'live' | 'demo' = 'live') {
    this.colMs = source === 'demo' ? 5000 : 1000;
    this.timeWindow = (source === 'demo' ? 15 : 5) * 60_000;
    this.ctx = canvas.getContext('2d')!;
    this.strip = document.createElement('canvas');
    this.sctx = this.strip.getContext('2d')!;
    this.bindEvents();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  // ---- setters ------------------------------------------------------------------------------------

  setView(v: View): void {
    this.view = { ...v };
    this.viewSet = true;
    this.live = false;
    this.targetT1 = null;
    this.invalidate();
  }

  setMode(m: 'size' | 'sides'): void {
    this.mode = m;
    this.rebuildStrip();
    this.invalidate();
  }

  reset(): void {
    this.view = { t0: 0, t1: 1, p0: 0, p1: 1 };
    this.live = true;
    this.viewSet = false;
    this.lastPrice = 0;
    this.feedAvailable = false;
    this.targetT1 = null;
    this.cols = [];
    this.candles = [];
    this.prints = [];
    this.liqs = [];
    this.levels = [];
    this.winAt = 0;
    this.strip.width = 0;
    this.strip.height = 0;
    this.invalidate();
  }

  setTimeWindow(ms: number): void {
    this.timeWindow = ms;
    this.view.t0 = this.view.t1 - ms;
    if (this.live) this.goLive(true);
    else this.invalidate();
  }

  setLayer(layer: ChartLayer, visible: boolean): void {
    this.layers[layer] = visible;
    this.invalidate();
  }

  setPrice(price: number): void {
    if (!(price > 0)) return;
    this.lastPrice = price;
    if (this.live && this.viewSet) this.followPrice();
    this.invalidate();
  }

  setFeedAvailable(available: boolean): void {
    if (this.feedAvailable === available) return;
    this.feedAvailable = available;
    this.invalidate();
  }

  pushColumn(c: GridColumn): void {
    if (this.cols.length === 0) {
      this.colT0 = c.t;
      this.bin = c.bin;
      this.initStrip(c);
    }
    let idx = Math.round((c.t - this.colT0) / this.colMs);
    if (idx < 0) return;
    if (idx >= this.stripCap) {
      const drop = Math.max(Math.floor(this.stripCap / 4), idx - this.stripCap + 1);
      this.trim(drop);
      idx = Math.round((c.t - this.colT0) / this.colMs);
    }
    this.cols[idx] = c;
    const top = c.p0 + c.bids.length * c.bin;
    if (c.p0 < this.stripTop - this.stripRows * this.bin || top > this.stripTop) {
      this.rebuildStrip(c); // price walked off the strip: recentre it
    } else {
      this.paintColumn(idx, c);
    }
    if (idx - this.winAt >= 60 && this.refreshWindow()) this.rebuildStrip();
    if (!this.viewSet) this.initView(c);
    if (this.live) {
      this.targetT1 = c.t + this.colMs;
      this.followPrice();
    }
    this.invalidate();
  }

  private initView(c: GridColumn): void {
    this.fitView(c.t + this.colMs, c.p0 + c.bids.length * c.bin / 2, c.bids.length * c.bin / 4);
  }

  private fitView(t1: number, fallback: number, fallbackHalf: number): void {
    const t0 = t1 - this.timeWindow;
    const visible = this.candles.filter(k => k.t + 60_000 >= t0 && k.t <= t1);
    const last = this.lastPrice || visible.at(-1)?.c || fallback;
    let mid = last;
    let half = Math.min(fallbackHalf, mid * .0075);
    if (visible.length) {
      const hi = Math.max(...visible.map(k => k.h), last);
      const lo = Math.min(...visible.map(k => k.l), last);
      mid = (hi + lo) / 2;
      half = Math.max((hi - lo) * .8, mid * .003);
    }
    this.view = { t0, t1, p0: mid - half, p1: mid + half };
    this.viewSet = true;
  }

  setCandles(c: Candle[]): void {
    this.candles = c;
    const last = c.at(-1);
    if (!this.viewSet && last && this.source === 'live') {
      this.fitView(last.t + 60_000, last.c, last.c * .004);
    }
    this.invalidate();
  }
  addPrints(t: Trade[]): void { this.prints = pruneBefore([...this.prints, ...t], this.colT0); this.invalidate(); }
  addLiqs(l: Liq[]): void { this.liqs = pruneBefore([...this.liqs, ...l], this.colT0); this.invalidate(); }
  setLevels(l: GradedLevel[]): void { this.levels = l; this.invalidate(); }

  /** Window to the latest data, keeping the current time span. */
  goLive(fit = false): void {
    this.live = true;
    const last = this.lastColumn();
    if (last) {
      if (fit) this.initView(last);
      this.targetT1 = last.t + this.colMs;
    } else if (fit && this.candles.length) {
      const candle = this.candles.at(-1)!;
      this.fitView(candle.t + 60_000, candle.c, candle.c * .004);
    }
    if (!fit) this.followPrice(true);
    this.invalidate();
  }

  // ---- strip --------------------------------------------------------------------------------------

  private initStrip(c: GridColumn): void {
    this.sizeStrip(c);
    this.win = autoWindow([c.bids, c.asks]);
  }

  private sizeStrip(c: GridColumn): void {
    const g = stripGeometry(c.bids.length);
    this.stripRows = g.rows;
    this.stripCap = g.cols;
    this.stripTop = c.p0 + c.bids.length * c.bin + Math.floor((g.rows - c.bids.length) / 2) * c.bin;
    this.strip.width = g.cols;
    this.strip.height = g.rows;
  }

  private paintColumn(idx: number, c: GridColumn): void {
    const n = c.bids.length;
    const img = this.sctx.createImageData(1, this.stripRows);
    const d = img.data;
    const wl = this.win.lo * 0.5;
    for (let i = 0; i < n; i++) {
      const bid = c.bids[i]!;
      const ask = c.asks[i]!;
      const usd = bid + ask;
      const price = c.p0 + (i + 1) * c.bin;
      const row = Math.round((this.stripTop - price) / this.bin);
      if (row < 0 || row >= this.stripRows) continue;
      const o = row * 4;
      if (usd <= 0) {
        if (c.reach && (price < c.reach[0] || price - c.bin > c.reach[1])) {
          d[o] = 73; d[o + 1] = 90; d[o + 2] = 99; d[o + 3] = 28;
        }
        continue;
      }
      const col = heatColor(Math.max(usd, wl), this.win.lo, this.win.hi, this.mode, bid >= ask ? 'bid' : 'ask');
      // below the window floor, fade out rather than hard-cut
      const a = usd >= this.win.lo ? 255 : Math.round(255 * Math.max(0, Math.min(1, (usd - wl) / (this.win.lo - wl))));
      d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = a;
    }
    this.sctx.putImageData(img, idx, 0);
  }

  /** Recompute the colour window from what we hold. True when it moved enough to repaint. */
  private refreshWindow(): boolean {
    this.winAt = this.cols.length;
    const arrs: Float32Array[] = [];
    const stride = Math.max(1, Math.floor(this.cols.length / 120));
    for (let i = 0; i < this.cols.length; i += stride) {
      const c = this.cols[i];
      if (c) arrs.push(c.bids, c.asks);
    }
    const w = autoWindow(arrs);
    const moved = Math.abs(Math.log(w.hi / this.win.hi)) > 0.15 || Math.abs(Math.log(w.lo / this.win.lo)) > 0.15;
    if (moved) this.win = w;
    return moved;
  }

  private rebuildStrip(recentre?: GridColumn): void {
    const first = this.cols.find((c) => c);
    if (!first) return;
    const last = recentre ?? this.lastColumn() ?? first;
    this.sizeStrip(last);
    this.sctx.clearRect(0, 0, this.stripCap, this.stripRows);
    for (let i = 0; i < this.cols.length; i++) {
      const c = this.cols[i];
      if (c) this.paintColumn(i, c);
    }
  }

  private trim(k: number): void {
    this.cols.splice(0, k);
    this.colT0 += k * this.colMs;
    this.prints = pruneBefore(this.prints, this.colT0);
    this.liqs = pruneBefore(this.liqs, this.colT0);
    this.rebuildStrip();
  }

  private lastColumn(): GridColumn | undefined {
    for (let i = this.cols.length - 1; i >= 0; i--) if (this.cols[i]) return this.cols[i];
    return undefined;
  }

  // ---- view / layout ------------------------------------------------------------------------------

  private profileWidth() { return this.w >= 700 ? 115 : this.w >= 525 ? 78 : 0; }
  private plot(): Plot {
    return { l: 0, t: 0, w: Math.max(1, this.w - AXIS_W - this.profileWidth()), h: Math.max(1, this.h - AXIS_H) };
  }
  private xOf(t: number) { const p = this.plot(); return p.l + ((t - this.view.t0) / (this.view.t1 - this.view.t0)) * p.w; }
  private yOf(price: number) { const p = this.plot(); return p.t + ((this.view.p1 - price) / (this.view.p1 - this.view.p0)) * p.h; }
  private tAt(x: number) { return this.view.t0 + (x / this.plot().w) * (this.view.t1 - this.view.t0); }
  private pAt(y: number) { return this.view.p1 - (y / this.plot().h) * (this.view.p1 - this.view.p0); }

  private followPrice(snap = false): void {
    const price = this.lastPrice || this.candles.at(-1)?.c;
    if (!price) return;
    const { p0, p1 } = this.view;
    const span = p1 - p0;
    if (snap || price < p0 + span * .12 || price > p1 - span * .12) {
      this.view.p0 = price - span / 2;
      this.view.p1 = price + span / 2;
    }
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = window.innerWidth < 768 ? 1 : window.devicePixelRatio || 1;
    this.canvas.style.touchAction = window.innerWidth < 768 ? 'pan-y' : 'none';
    this.w = Math.max(1, Math.round(rect.width));
    this.h = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.invalidate();
  }

  // ---- interaction --------------------------------------------------------------------------------

  private bindEvents(): void {
    const c = this.canvas;
    const pos = (e: MouseEvent) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    c.addEventListener('wheel', (e) => {
      const { x, y } = pos(e);
      if (!this.viewSet || x > this.plot().w) return;
      e.preventDefault();
      const f = Math.exp(Math.max(-200, Math.min(200, e.deltaY)) * 0.0015);
      const v = this.view;
      if (e.shiftKey) {
        const pa = this.pAt(y);
        const minSpan = 20 * this.bin;
        let k = f;
        if ((v.p1 - v.p0) * k < minSpan) k = minSpan / (v.p1 - v.p0);
        v.p0 = pa - (pa - v.p0) * k; v.p1 = pa + (v.p1 - pa) * k;
      } else {
        const span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, (v.t1 - v.t0) * f));
        this.timeWindow = span;
        c.dispatchEvent(new Event('map:zoom'));
        if (this.live) { v.t0 = v.t1 - span; this.targetT1 = v.t1; } // live: the right edge stays put
        else { const ta = this.tAt(x); const k = (ta - v.t0) / (v.t1 - v.t0); v.t0 = ta - span * k; v.t1 = v.t0 + span; }
      }
      this.invalidate();
    }, { passive: false });
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      this.mouse = pos(e);
      this.drag = { ...this.mouse, view: { ...this.view } };
      c.style.cursor = 'grabbing';
    });
    c.addEventListener('pointermove', (e) => {
      this.mouse = pos(e);
      if (this.drag) {
        const p = this.plot();
        const dx = this.mouse.x - this.drag.x;
        const dy = this.mouse.y - this.drag.y;
        const dv = this.drag.view;
        const dt = (dx / p.w) * (dv.t1 - dv.t0);
        const dp = (dy / p.h) * (dv.p1 - dv.p0);
        this.view = { t0: dv.t0 - dt, t1: dv.t1 - dt, p0: dv.p0 + dp, p1: dv.p1 + dp };
        if (Math.abs(dx) > 2) { this.live = false; this.targetT1 = null; }
      }
      this.invalidate();
    });
    const end = (e: PointerEvent) => { if (this.drag) { this.drag = null; c.style.cursor = 'crosshair'; c.releasePointerCapture(e.pointerId); } };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { this.mouse = null; this.invalidate(); });
    c.addEventListener('dblclick', () => this.goLive());
    c.style.cursor = 'crosshair';
  }

  // ---- drawing ------------------------------------------------------------------------------------

  /** Stops the rAF loop while the tab is hidden; data keeps arriving, and one redraw runs on resume. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    } else this.invalidate();
  }

  private invalidate(): void {
    this.dirty = true;
    if (!this.paused && !this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.dirty) this.draw(); });
  }

  draw(): void {
    this.dirty = false;
    // Glide the live window toward the newest column rather than jumping.
    if (this.live && this.targetT1 !== null) {
      const gap = this.targetT1 - this.view.t1;
      const spanNow = this.view.t1 - this.view.t0;
      if (Math.abs(gap) > spanNow) {
        this.view.t1 = this.targetT1; this.view.t0 = this.view.t1 - spanNow; // bulk load: snap, don't scroll
      } else if (Math.abs(gap) > this.colMs * 0.01) {
        const span = this.view.t1 - this.view.t0;
        this.view.t1 += gap * 0.18;
        this.view.t0 = this.view.t1 - span;
        this.invalidate();
      } else if (gap !== 0) {
        const span = this.view.t1 - this.view.t0;
        this.view.t1 = this.targetT1; this.view.t0 = this.view.t1 - span;
      }
    }
    const g = this.ctx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.textAlign = 'left'; g.setLineDash([]); g.globalAlpha = 1;
    g.fillStyle = PALETTE.ink;
    g.fillRect(0, 0, this.w, this.h);
    const p = this.plot();
    g.save();
    g.beginPath(); g.rect(p.l, p.t, p.w, p.h); g.clip();
    this.drawHeat(g, p);
    this.drawGrid(g, p);
    if (this.layers.levels) this.drawLevels(g, p);
    this.drawCandles(g, p);
    this.drawMarks(g, p);
    g.restore();
    this.drawAxes(g, p);
    this.drawDepthProfile(g, p);
    this.drawStatus(g, p);
    if (this.mouse && !this.drag) this.drawCrosshair(g, p);
  }

  private drawHeat(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    if (!this.stripRows || this.cols.length === 0) return;
    const v = this.view;
    // visible window in strip pixels (x: columns, y: rows from the top price)
    const sx0 = (v.t0 - this.colT0) / this.colMs;
    const sx1 = (v.t1 - this.colT0) / this.colMs;
    const sy0 = (this.stripTop - v.p1) / this.bin;
    const sy1 = (this.stripTop - v.p0) / this.bin;
    const fx = p.w / (sx1 - sx0);
    const fy = p.h / (sy1 - sy0);
    // clip the source rectangle to the strip, adjusting the destination to match
    const cx0 = Math.max(0, sx0), cx1 = Math.min(this.cols.length, sx1);
    const cy0 = Math.max(0, sy0), cy1 = Math.min(this.stripRows, sy1);
    if (cx1 <= cx0 || cy1 <= cy0) return;
    g.imageSmoothingEnabled = fx < 1 || fy < 1; // sharp cells when zoomed in, soft when minified
    g.imageSmoothingQuality = 'high';
    g.globalAlpha = 0.96;
    g.drawImage(this.strip, cx0, cy0, cx1 - cx0, cy1 - cy0,
      p.l + (cx0 - sx0) * fx, p.t + (cy0 - sy0) * fy, (cx1 - cx0) * fx, (cy1 - cy0) * fy);
    g.globalAlpha = 1;
  }

  private drawGrid(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    const v = this.view;
    g.lineWidth = 1;
    g.strokeStyle = 'rgb(232 241 238 / 0.06)';
    g.beginPath();
    const ps = priceStep(v.p1 - v.p0, p.h / 70);
    for (let q = Math.ceil(v.p0 / ps) * ps; q < v.p1; q += ps) {
      const y = Math.round(this.yOf(q)) + 0.5;
      g.moveTo(p.l, y); g.lineTo(p.l + p.w, y);
    }
    const stepMs = niceStep(((v.t1 - v.t0) / 60_000) / (p.w / 120), NICE_MIN) * 60_000;
    const off = 330 * 60_000;
    for (let t = Math.ceil((v.t0 + off) / stepMs) * stepMs - off; t < v.t1; t += stepMs) {
      const x = Math.round(this.xOf(t)) + 0.5;
      g.moveTo(x, p.t); g.lineTo(x, p.t + p.h);
    }
    g.stroke();
  }

  private drawCandles(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    if (!this.candles.length) return;
    const cMs = this.candles.length > 1 ? this.candles[1]!.t - this.candles[0]!.t : 60_000;
    const bw = Math.max(1, Math.min(22, cMs / (this.view.t1 - this.view.t0) * p.w * .72));
    for (const c of this.candles) {
      if (c.t + cMs < this.view.t0 || c.t > this.view.t1) continue;
      const x = Math.round(this.xOf(c.t + cMs / 2)) + 0.5;
      const up = c.c >= c.o;
      const yo = this.yOf(c.o), yc = this.yOf(c.c);
      const top = Math.round(Math.min(yo, yc)), hgt = Math.max(2, Math.round(Math.abs(yc - yo)));
      // wick: a dark halo under a light line keeps it legible over bright cells
      g.lineWidth = 3; g.strokeStyle = 'rgb(7 11 13 / 0.85)';
      g.beginPath(); g.moveTo(x, this.yOf(c.h)); g.lineTo(x, this.yOf(c.l)); g.stroke();
      g.lineWidth = 1; g.strokeStyle = up ? PALETTE.holds : PALETTE.ask;
      g.beginPath(); g.moveTo(x, this.yOf(c.h)); g.lineTo(x, this.yOf(c.l)); g.stroke();
      if (bw >= 3) {
        const bx = Math.round(x - bw / 2) + 0.5, bww = Math.max(3, Math.round(bw));
        g.fillStyle = up ? PALETTE.holds : PALETTE.ask;
        g.fillRect(bx, top, bww, hgt);
        g.lineWidth = 1; g.strokeStyle = PALETTE.ink;
        g.strokeRect(bx, top + 0.5, bww, hgt - 1);
      }
    }
  }

  private drawMarks(g: CanvasRenderingContext2D, p: Plot): void {
    const { t0, t1 } = this.view;
    const prints = this.layers.trades ? this.prints : [];
    for (const t of prints) {
      if (t.t < t0 || t.t > t1) continue;
      const x = this.xOf(t.t), y = this.yOf(t.px);
      if (y < -20 || y > p.h + 20) continue;
      const rad = Math.max(2.5, Math.min(9, 0.005 * Math.sqrt(t.usd))); // area ~ usd
      g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2);
      g.fillStyle = t.side === 'buy' ? 'rgb(57 198 227 / 0.55)' : 'rgb(255 122 107 / 0.55)';
      g.fill();
      g.lineWidth = 1; g.strokeStyle = t.side === 'buy' ? PALETTE.bid : PALETTE.ask;
      g.stroke();
    }
    const liqs = this.layers.liquidations ? this.liqs : [];
    for (const l of liqs) {
      if (l.t < t0 || l.t > t1) continue;
      const x = this.xOf(l.t), y = this.yOf(l.px);
      if (y < -20 || y > p.h + 20) continue;
      const r = Math.max(2.5, Math.min(7, 0.0045 * Math.sqrt(l.usd)));
      g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath();
      g.fillStyle = l.side === 'long' ? 'rgb(255 122 107 / 0.7)' : 'rgb(57 198 227 / 0.7)';
      g.fill();
      g.lineWidth = 1; g.strokeStyle = PALETTE.text; g.stroke();
    }
  }

  private drawLevels(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    const labels: Array<{ y: number; text: string; color: string; alpha: number }> = [];
    g.font = `500 11px ${FONT_NUM}`;
    g.textBaseline = 'middle';
    for (const lv of this.levels) {
      const st = levelStyle(lv.grade);
      const y = Math.round(this.yOf(lv.price)) + 0.5;
      if (y < -10 || y > p.h + 10) continue;
      const yTop = this.yOf(lv.hi), yBot = this.yOf(lv.lo);
      if (yBot - yTop > 2) {
        g.globalAlpha = 0.1 * st.alpha;
        g.fillStyle = st.color;
        g.fillRect(p.l, yTop, p.w, yBot - yTop);
      }
      g.globalAlpha = st.alpha;
      g.strokeStyle = st.color; g.lineWidth = st.width; g.setLineDash(st.dash);
      g.beginPath(); g.moveTo(p.l, y); g.lineTo(p.l + p.w, y); g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
      const name = lv.name ?? TYPE_NAME[lv.type] ?? lv.type;
      const size = lv.usd ? ` ${fmtUsd(lv.usd)}` : '';
      if (p.w > 245 || st.dash.length === 0) {
        const sizeLabel = p.w > 380 ? size : '';
        labels.push({ y, text: `${name}${sizeLabel} · ${st.tag}`, color: st.color, alpha: Math.max(.76, st.alpha) });
      }
    }
    // right-aligned labels inside the plot, nudged apart so none overlap
    labels.sort((a, b) => a.y - b.y);
    let prev = -Infinity;
    for (const lb of labels) {
      const y = Math.max(12, lb.y, prev + 17);
      if (y > p.h - 12) break;
      prev = y;
      const wTxt = g.measureText(lb.text).width;
      const x = p.l + p.w - 8 - wTxt;
      g.globalAlpha = 0.88; g.fillStyle = PALETTE.ink;
      g.fillRect(x - 6, y - 8, wTxt + 12, 16);
      g.globalAlpha = lb.alpha; g.fillStyle = lb.color;
      g.fillRect(x - 6, y - 8, 2, 16);
      g.fillText(lb.text, x, y + 0.5);
      g.globalAlpha = 1;
    }
  }

  private drawAxes(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    const v = this.view;
    g.fillStyle = PALETTE.panel;
    g.fillRect(p.w, 0, AXIS_W, this.h);
    g.fillRect(0, p.h, this.w, AXIS_H);
    g.strokeStyle = PALETTE.rule; g.lineWidth = 1;
    g.beginPath(); g.moveTo(p.w + 0.5, 0); g.lineTo(p.w + 0.5, p.h); g.lineTo(0, p.h + 0.5); g.stroke();
    g.font = `400 11px ${FONT_NUM}`;
    g.fillStyle = PALETTE.muted;
    g.textBaseline = 'middle'; g.textAlign = 'left';
    const ps = priceStep(v.p1 - v.p0, p.h / 70);
    for (let q = Math.ceil(v.p0 / ps) * ps; q < v.p1; q += ps) {
      const y = this.yOf(q);
      if (y < 8 || y > p.h - 8) continue;
      g.fillText(q.toLocaleString('en-US', { maximumFractionDigits: 0 }), p.w + 8, y);
    }
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const stepMs = niceStep(((v.t1 - v.t0) / 60_000) / (p.w / 120), NICE_MIN) * 60_000;
    const off = 330 * 60_000;
    for (let t = Math.ceil((v.t0 + off) / stepMs) * stepMs - off; t < v.t1; t += stepMs) {
      const x = this.xOf(t);
      if (x < 20 || x > p.w - 20) continue;
      g.fillText(istHm(t), x, p.h + AXIS_H / 2 + 1);
    }
    g.textAlign = 'left';
    // last price tag
    const last = this.lastPrice || this.candles.at(-1)?.c;
    if (last) {
      const y = this.yOf(last);
      if (y > 0 && y < p.h) {
        g.fillStyle = PALETTE.text; g.fillRect(p.w, y - 9, AXIS_W, 18);
        g.fillStyle = PALETTE.ink; g.font = `500 11px ${FONT_NUM}`;
        g.fillText(last.toLocaleString('en-US', { maximumFractionDigits: 1 }), p.w + 8, y + 0.5);
      }
    }
  }

  private drawDepthProfile(g: CanvasRenderingContext2D, p: Plot): void {
    const width = this.profileWidth();
    if (!width) return;
    const x = p.w + AXIS_W;
    g.fillStyle = PALETTE.panel;
    g.fillRect(x, 0, width, p.h);
    g.strokeStyle = PALETTE.rule;
    g.beginPath();
    g.moveTo(x + .5, 0); g.lineTo(x + .5, p.h);
    g.stroke();

    const col = this.lastColumn();
    if (col && (this.source === 'demo' || this.feedAvailable)) {
      const low = Math.max(0, Math.floor((this.view.p0 - col.p0) / col.bin));
      const high = Math.min(col.bids.length, Math.ceil((this.view.p1 - col.p0) / col.bin));
      let max = 0;
      for (let i = low; i < high; i++) max = Math.max(max, col.bids[i]! + col.asks[i]!);
      const scale = (value: number) => max > 0 ? (width - 10) * Math.sqrt(value / max) : 0;
      g.save();
      g.beginPath();
      g.rect(x, 0, width, p.h);
      g.clip();
      for (let i = low; i < high; i++) {
        const bid = col.bids[i]!, ask = col.asks[i]!;
        if (!(bid + ask > 0)) continue;
        const py = this.yOf(col.p0 + (i + 1) * col.bin);
        const height = Math.max(1, this.yOf(col.p0 + i * col.bin) - py - 1);
        const bidWidth = scale(bid + ask) * bid / (bid + ask);
        g.fillStyle = 'rgb(57 198 227 / .52)';
        g.fillRect(x + 2, py, bidWidth, height);
        g.fillStyle = 'rgb(255 122 107 / .55)';
        g.fillRect(x + 2 + bidWidth, py, scale(bid + ask) - bidWidth, height);
      }
      g.restore();
    }
    g.fillStyle = PALETTE.muted;
    g.font = `500 10px ${FONT_UI}`;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText('ALL BOOKS', x + 7, p.h + AXIS_H / 2);
  }

  private drawStatus(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    g.font = `500 11px ${FONT_UI}`;
    g.textBaseline = 'middle'; g.textAlign = 'left';
    let following = 'DEMO';
    let readyColor: string = PALETTE.muted;
    if (this.source === 'live') {
      following = this.feedAvailable ? 'LIVE' : this.cols.length ? 'FEEDS PAUSED' : 'CONNECTING';
      readyColor = this.feedAvailable ? PALETTE.holds : PALETTE.breaks;
    }
    const paused = this.source === 'demo' ? 'DEMO PAUSED · double-click to resume' : 'PAUSED · double-click to return to live';
    const text = this.live ? following : paused;
    const col = this.live ? readyColor : PALETTE.breaks;
    const wTxt = g.measureText(text).width;
    g.fillStyle = 'rgb(7 11 13 / 0.78)';
    g.fillRect(p.l + 10, p.t + 10, wTxt + 30, 22);
    g.fillStyle = col;
    g.beginPath(); g.arc(p.l + 22, p.t + 21, 3, 0, Math.PI * 2); g.fill();
    g.fillText(text, p.l + 31, p.t + 21.5);
    this.drawLegend(g, p);
  }

  /** Heat key, bottom-left: what the colours are, and the window they span. */
  private drawLegend(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    const x = p.l + 12, y = p.h - 28, w = 150;
    g.fillStyle = 'rgb(7 11 13 / 0.78)';
    g.fillRect(x - 6, y - 16, w + 12, 40);
    const grad = g.createLinearGradient(x, 0, x + w, 0);
    if (this.mode === 'sides') {
      grad.addColorStop(0, PALETTE.bid);
      grad.addColorStop(.47, PALETTE.ink);
      grad.addColorStop(.53, PALETTE.ink);
      grad.addColorStop(1, PALETTE.ask);
    } else {
      PALETTE.ramp.forEach((color, i) => grad.addColorStop(i / 3, color));
    }
    g.fillStyle = grad; g.fillRect(x, y, w, 6);
    g.font = `400 10px ${FONT_NUM}`; g.fillStyle = PALETTE.muted; g.textBaseline = 'alphabetic';
    g.fillText(this.mode === 'sides' ? 'Bids' : fmtUsd(this.win.lo), x, y + 19);
    g.textAlign = 'right'; g.fillText(this.mode === 'sides' ? 'Asks' : fmtUsd(this.win.hi), x + w, y + 19);
    g.textAlign = 'left';
    g.font = `500 10px ${FONT_UI}`; g.fillText('RESTING ORDERS', x, y - 5);
  }

  private nearestLevel(y: number): GradedLevel | null {
    let best: GradedLevel | null = null;
    let bd = 10;
    for (const lv of this.levels) {
      const d = Math.abs(this.yOf(lv.price) - y);
      if (d < bd) { bd = d; best = lv; }
    }
    return best;
  }

  private drawCrosshair(g: CanvasRenderingContext2D, p: { l: number; t: number; w: number; h: number }): void {
    const m = this.mouse!;
    if (m.x < 0 || m.x > p.w || m.y < 0 || m.y > p.h) return;
    g.strokeStyle = 'rgb(232 241 238 / 0.35)'; g.lineWidth = 1; g.setLineDash([3, 4]);
    g.beginPath(); g.moveTo(Math.round(m.x) + 0.5, 0); g.lineTo(Math.round(m.x) + 0.5, p.h);
    g.moveTo(0, Math.round(m.y) + 0.5); g.lineTo(this.w, Math.round(m.y) + 0.5); g.stroke();
    g.setLineDash([]);
    const price = this.pAt(m.y), t = this.tAt(m.x);
    g.font = `500 11px ${FONT_NUM}`; g.textBaseline = 'middle';
    g.fillStyle = PALETTE.text; g.fillRect(p.w, m.y - 9, AXIS_W, 18);
    g.fillStyle = PALETTE.ink; g.textAlign = 'left';
    g.fillText(price.toLocaleString('en-US', { maximumFractionDigits: 1 }), p.w + 8, m.y + 0.5);
    g.fillStyle = PALETTE.text; g.fillRect(m.x - 30, p.h, 60, AXIS_H);
    g.fillStyle = PALETTE.ink; g.textAlign = 'center';
    g.fillText(istHm(t), m.x, p.h + AXIS_H / 2 + 1);
    g.textAlign = 'left';

    // tooltip: price, resting USD at the cell, nearest level
    const ci = Math.round((t - this.colT0) / this.colMs);
    const col = this.cols[ci];
    let heat = '—';
    if (col) {
      const bi = Math.floor((price - col.p0) / col.bin);
      const usd = (col.bids[bi] ?? 0) + (col.asks[bi] ?? 0);
      if (usd > 0) heat = `${fmtUsd(usd)} ${(col.bids[bi] ?? 0) >= (col.asks[bi] ?? 0) ? 'bid' : 'ask'}`;
    }
    const lv = this.layers.levels ? this.nearestLevel(m.y) : null;
    const rows: Array<[string, string, string]> = [
      ['Price', price.toLocaleString('en-US', { maximumFractionDigits: 1 }), PALETTE.text],
      ['Resting', heat, PALETTE.text],
    ];
    if (lv) {
      const st = levelStyle(lv.grade);
      rows.push([lv.name ?? TYPE_NAME[lv.type] ?? lv.type, st.tag, st.color]);
    }
    g.font = `400 11px ${FONT_NUM}`;
    const lw = Math.max(...rows.map((r) => g.measureText(r[0]).width));
    const vw = Math.max(...rows.map((r) => g.measureText(r[1]).width));
    const bw = lw + vw + 36, bh = rows.length * 18 + 12;
    let bx = m.x + 16, by = m.y + 16;
    if (bx + bw > p.w - 4) bx = m.x - 16 - bw;
    if (by + bh > p.h - 4) by = m.y - 16 - bh;
    g.fillStyle = 'rgb(12 19 23 / 0.94)'; g.fillRect(bx, by, bw, bh);
    g.strokeStyle = PALETTE.rule; g.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    g.textBaseline = 'middle';
    rows.forEach((r, i) => {
      const yy = by + 15 + i * 18;
      g.fillStyle = PALETTE.muted; g.fillText(r[0], bx + 12, yy);
      g.fillStyle = r[2]; g.fillText(r[1], bx + 24 + lw, yy);
    });
  }
}
