import type { Candle, Coin, GridColumn, Level, Liq, Trade } from '../../types';
import type { Grade } from '../../grade/gradeFor';
import type { Hit } from '../../app/hits';
import { fmtUsd } from '../../util/format';
import { sweepStep, type Sweep } from '../../engine/sweeps';
import { noteFor } from '../rail/notes';
import { fullPrice } from '../../app/ladderModel';
import { autoWindow, EMPTY_WINDOW, heatWriter, visibleWindow } from './heat';
import type { BookMinute } from '../../data/sharedDepth';
import { historyStartTime, MINUTE_MS, minuteDrawSpan, minuteStripSpan, paintMinuteColumn } from './minuteLayer';
import { PrintLayer, paintPrints } from './printLayer';
import { pruneBefore, stripGeometry } from './strip';
import { HIT_FADE_MS, hitMark, levelName, levelState, levelStyle } from './levels';
import { mergeTags, TAG_H, type MergedTag } from './tags';
import { FONT_NUM, FONT_UI, PALETTE } from './palette';
import { PHONE_QUERY } from '../phone';
import { HOVER_STROKE, currentHover, drawHoverLine, onHover, setHover } from '../crosshair';
import { sma20 } from '../../engine/sma';
import { candleMsFor, longerCandles, mergeCandles } from '../../engine/candles';
import { CLICK_PX, clampTime, liveWindow, type DataSpan } from './viewLimits';
import {
  barLen, entryOf, ENTRY_COLOR, ladderCaption, ladderRows, ladderScale, LADDER_MIN_PLOT_W, LADDER_W, liqOf, LIQ_COLOR, mapAge,
  rowTipRows, skewText, STOP_COLOR, stopOf, topZones, TP_COLOR, tpOf, zoneLabel, type LadderRow,
} from './liqmap';
import type { LiqMap } from '../../types';

export interface View { t0: number; t1: number; p0: number; p1: number }
export type ChartLayer = 'trades' | 'liquidations' | 'sweeps' | 'levels' | 'sma' | 'liqmap';
type Plot = { l: number; t: number; w: number; h: number };
type PriceTick = { price: number; label: string };
export type GradedLevel = Level & { grade: Grade };
/** The `detail` of the `map:view` event, dispatched on `window`. Plot values are CSS px from the map root's left edge. */
export interface MapViewDetail { t0: number; t1: number; plotLeft: number; plotWidth: number }
export interface MapHooks {
  /** Low and high USD of the heat scale, when it changes. */
  average?: (value: number | null, ms: number) => void;
  legend?: (lo: number, hi: number) => void;
  /** What the map is doing ('live', 'paused', ...), when it changes. */
  status?: (text: string, tone: 'ok' | 'warn' | 'idle') => void;
  /** Whether the view follows the latest data and whether price fits itself, when either changes. */
  mode?: (m: { live: boolean; autoPrice: boolean }) => void;
  /** The header readout of the liquidation map ("HL longs ... "), or null to hide it; `stale` says how old a stale map is. */
  liq?: (m: { text: string | null; stale: boolean; minutes: number; hasTime?: boolean }) => void;
}

const MIN_AXIS_W = 69;
const MIN_PRICE_BINS = 20; // the smallest price span a manual zoom reaches, in bins
const SHORT_MIN_BINS = 8; // the same for windows up to 5 minutes (and the auto-fit floor)
const SWEEP_R = [5, 7, 10] as const; // triangle half-size by USD step
const SWEEP_HOVER_PX = 8;
const AXIS_H = 4; // a thin gutter: the shared time axis below the panes carries the time labels
const CANDLE_MS = 60_000; // the 1-minute series (the default drawn size); data-span maths for the live edge
const NEARBY_LEVEL_DISTANCE = .008;
const MIN_SPAN = CANDLE_MS;
const MAX_SPAN = 24 * 3_600_000;
export const NICE_MIN = [1, 2, 5, 10, 15, 30, 60, 120, 240];

export const istHm = (ms: number) => {
  const d = new Date(ms + 330 * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
export const istHms = (ms: number) => {
  const d = new Date(ms + 330 * 60_000);
  return `${istHm(ms)}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
};
/** Time-grid steps in seconds for short spans, then the minute steps (as seconds). */
export const NICE_SEC = [5, 10, 15, 30, ...NICE_MIN.map(m => m * 60)];
/** The grid step in ms for a span and a target spacing: whole seconds under a minute, else the minute steps. */
export const timeStepMs = (spanMs: number, plotPx: number, gridPx = 120) =>
  niceStep(spanMs / 1000 / (plotPx / gridPx), NICE_SEC) * 1000;
/** A crosshair or tooltip time: seconds are shown in 1m/5m views (span up to 5 minutes). */
export const istHover = (ms: number, spanMs: number) => spanMs <= 5 * 60_000 ? istHms(ms) : istHm(ms);
/** A tick label: HH:MM:SS when the step is under a minute, else HH:MM. */
export const istLabel = (ms: number, stepMs: number) => stepMs < 60_000 ? istHms(ms) : istHm(ms);
export const niceStep = (target: number, steps: number[]) => steps.find((s) => s >= target) ?? steps[steps.length - 1]!;
const priceStep = (range: number, rows: number) => {
  const raw = range / Math.max(2, rows);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
};
const priceFormats = new Map<number, Intl.NumberFormat>();

/**
 * Canvas 2D liquidity map. Columns are painted once into an offscreen strip (one pixel per column, one per
 * price bin) and blitted each frame; the main canvas only redraws when something changed.
 */
/** Longest run of skipped columns treated as a late tick (matches ColumnScheduler's 5 s gap); longer is a real gap. */
const MAX_FILL_HOLE = 5;

const WINDOW_DEBOUNCE_MS = 500;
const tagColor = (tag: MergedTag) => levelStyle(tag.levels.find(l => levelState(l.grade) === tag.state)!.grade).color;

export class MapRenderer {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;
  private axisWidth = MIN_AXIS_W;

  private view: View = { t0: 0, t1: 1, p0: 0, p1: 1 };
  private live = true;
  private feedAvailable = false;
  private targetT1: number | null = null;
  private viewSet = false;
  private fittedCandles = false;
  private autoPrice = true;
  private timeWindow: number;
  private lastPrice = 0;
  private snapshotPrice = 0;
  private layers: Record<ChartLayer, boolean> = { trades: true, liquidations: true, sweeps: true, levels: true, sma: true, liqmap: true };

  private cols: Array<GridColumn | undefined> = [];
  private colT0 = 0;
  private colMs: number;
  private receivedColumn = false;
  private bin = 1;
  private phone = false; // the panes have no crosshair here, so the map draws its own time tag
  private stripTop = 0; // price at the top edge of strip row 0
  private strip: HTMLCanvasElement;
  private sctx: CanvasRenderingContext2D;
  private stripRows = 0;
  private stripCap = 4096; // columns held in the offscreen strip
  private win = { ...EMPTY_WINDOW };
  private winAt = 0;
  private winTimer: ReturnType<typeof setTimeout> | null = null;
  private winView = '';

  /** The 24 h 1-minute book layer, left of the 1 s heat: one pixel column per minute from minT0. */
  private mins: Array<BookMinute | undefined> = [];
  private minT0 = 0;
  private minTop = 0;
  private minRows = 0;
  private minBin = 1;
  private minKey = '';
  private minStrip: HTMLCanvasElement;
  private minCtx: CanvasRenderingContext2D;

  private candles: Candle[] = [];
  private smaCache: { bars: Candle[]; ms: number; values: Array<number | null> } | null = null;
  private shortCandles: Candle[] = [];
  private mergedShort: { src: Candle[]; len: number; last: Candle | undefined; lastC?: number; lastV?: number; bars: Candle[] } | null = null;
  /** The 1-minute series merged into 5m/15m/1h candles for long ranges, cached like `mergedShort`. */
  private mergedLong: { ms: number; src: Candle[]; len: number; last: Candle | undefined; lastC?: number; lastH?: number; lastL?: number; lastV?: number; bars: Candle[] } | null = null;
  private prints: Trade[] = [];
  private printLayer?: PrintLayer;
  private liqs: Liq[] = [];
  private levels: GradedLevel[] = [];
  private sweeps: readonly Sweep[] = [];
  private sweepCoin: Coin = 'BTC';
  /** Where the level tags were drawn last frame, for hover. */
  private tagBoxes: Array<{ x: number; y: number; w: number; tag: MergedTag }> = [];
  private hits: Hit[] = [];
  /** The Hyperliquid liquidation map for the coin on screen (BTC/ETH only), and when the grader made it (null: never stale). */
  private liq: { map: LiqMap; share: number | null; generatedMs: number | null } | null = null;
  private liqSupported = true;
  private ladderCache: LadderRow[] = [];
  private shownLiq = '';

  private hooks: MapHooks = {};
  private plotLeft = 0; // the plot's left edge, CSS px from the map root
  private sent: MapViewDetail | null = null;
  private shownLegend = '';
  private shownAverage = '';
  private shownStatus = '';

  private mouse: { x: number; y: number } | null = null;
  private paneHover = false; // the shared crosshair is currently driven by a pane
  private drag: { x: number; y: number; view: View; travel: number; moved: boolean } | null = null;
  private dirty = false;
  private raf = 0;
  private fadeTimer?: ReturnType<typeof setTimeout>;
  private paused = false;
  private axisDrag: { y: number; view: View; travel: number } | null = null;
  private shownMode = '';

  constructor(private canvas: HTMLCanvasElement, private source: 'live' | 'demo' = 'live') {
    this.colMs = source === 'demo' ? 5000 : 1000;
    this.timeWindow = (source === 'demo' ? 15 : 5) * 60_000;
    this.ctx = canvas.getContext('2d')!;
    this.strip = document.createElement('canvas');
    this.sctx = this.strip.getContext('2d')!;
    this.minStrip = document.createElement('canvas');
    this.minCtx = this.minStrip.getContext('2d')!;
    this.bindEvents();
    onHover(h => { if (h?.source === 'pane' || this.paneHover) this.invalidate(); this.paneHover = h?.source === 'pane'; });
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  // ---- setters ------------------------------------------------------------------------------------

  setView(v: View): void {
    this.view = { ...v };
    this.viewSet = true;
    this.live = false;
    this.autoPrice = false;
    this.targetT1 = null;
    this.invalidate();
  }

  setHooks(hooks: MapHooks): void {
    this.hooks = hooks;
    this.shownAverage = '';
    this.shownLegend = '';
    this.shownStatus = '';
    this.shownMode = '';
    this.shownLiq = '';
    this.invalidate();
  }

  reset(bin = 1): void {
    this.view = { t0: 0, t1: 1, p0: 0, p1: 1 };
    this.live = true;
    this.viewSet = false;
    this.fittedCandles = false;
    this.autoPrice = true;
    this.lastPrice = 0;
    this.snapshotPrice = 0;
    this.feedAvailable = false;
    this.targetT1 = null;
    this.bin = bin;
    this.smaCache = null;
    this.candles = [];
    this.shortCandles = [];
    this.mergedShort = null;
    this.mergedLong = null;
    this.levels = [];
    this.liq = null;
    this.resetDepth();
  }

  followsLive(): boolean { return this.live; }

  resetDepth(): void {
    this.cols = [];
    this.colT0 = 0;
    this.receivedColumn = false;
    this.prints = [];
    this.printLayer = undefined;
    this.liqs = [];
    this.sweeps = [];
    this.tagBoxes = [];
    this.hits = [];
    this.ladderCache = [];
    this.winAt = 0;
    if (this.winTimer) clearTimeout(this.winTimer);
    this.winTimer = null;
    this.winView = '';
    this.win = { ...EMPTY_WINDOW };
    this.stripRows = 0;
    this.strip.width = 0;
    this.strip.height = 0;
    this.mins = [];
    this.minT0 = 0;
    this.minRows = 0;
    this.minKey = '';
    this.minStrip.width = 0;
    this.minStrip.height = 0;
    this.invalidate();
  }

  setTimeWindow(ms: number): void {
    this.timeWindow = ms;
    if (this.live) {
      this.view.t0 = this.view.t1 - ms;
      this.goLive(true);
      return;
    }
    const span = this.dataSpan();
    const next = { ...this.view, t0: this.view.t1 - ms };
    this.view = span ? clampTime(next, span, MIN_SPAN, MAX_SPAN) : next;
    this.invalidate();
  }

  /** Price fits the visible candles and levels (on) or stays where the user scaled it (off). */
  setAutoPrice(on: boolean): void {
    this.autoPrice = on;
    if (on) this.adjustPriceFit(true);
    this.invalidate();
  }

  /** Current width in CSS px of the price gutter right of the plot. */
  priceAxisWidth(): number { return this.axisWidth; }

  setLayer(layer: ChartLayer, visible: boolean): void {
    this.layers[layer] = visible;
    if (layer === 'trades' && !visible) this.printLayer = undefined;
    if ((layer === 'levels' || layer === 'sma') && this.live) this.adjustPriceFit(true);
    this.invalidate();
  }

  setPrice(price: number): void {
    if (!(price > 0) || !Number.isFinite(price)) return;
    this.lastPrice = price;
    if (this.live && this.viewSet) this.adjustPriceFit();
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
    // A late tick leaves skipped seconds with no column (books kept running; only sampling was late).
    // Fill a short hole (<= MAX_FILL_HOLE columns) with this column so the map shows no stripe.
    // Only when idx is past the newest index: out-of-order / duplicate columns never fill.
    const newest = this.cols.length - 1;
    const fillFrom = this.receivedColumn && idx > newest + 1 && idx - newest - 1 <= MAX_FILL_HOLE ? newest + 1 : idx;
    this.receivedColumn = true;
    // The fills hold a reference to the same column object: columns are immutable once pushed
    // (nothing mutates bids/asks/t), so sharing is safe and costs no memory. isFill() tells them apart.
    for (let i = fillFrom; i <= idx; i++) this.cols[i] = c;
    const top = c.p0 + c.bids.length * c.bin;
    if (idx >= this.strip.width || c.p0 < this.stripTop - this.stripRows * this.bin || top > this.stripTop) {
      this.rebuildStrip(c); // price walked off the strip: recentre it
    } else {
      for (let i = fillFrom; i <= idx; i++) this.paintColumn(i, c);
    }
    if (idx - this.winAt >= 60 && this.refreshWindow()) this.rebuildStrip();
    if (!this.viewSet) this.initView(c);
    if (this.live) {
      this.targetT1 = c.t + this.colMs;
      this.adjustPriceFit();
    }
    this.invalidate();
  }

  /** Merge the observed samples without interpolating over time when this page was closed. */
  restoreColumns(history: GridColumn[], now = Date.now()): void {
    const cached = history.at(-1);
    if (!cached) return;
    const live = this.lastColumn();
    const last = live && live.t >= cached.t ? live : cached;
    const oldest = Math.min(history[0]!.t, live ? this.colT0 : cached.t);
    const { cols: capacity } = stripGeometry(last.bids.length);
    const start = Math.max(oldest, last.t - (capacity - 1) * this.colMs);
    if (history.every(c => {
      const i = (c.t - this.colT0) / this.colMs;
      return c.t < start || this.cols[i] && !this.isFill(i);
    })) return;
    const columns: Array<GridColumn | undefined> = [];
    for (const c of history) {
      if (c.t >= start) columns[(c.t - start) / this.colMs] = c;
    }
    this.cols.forEach((c, i) => {
      const at = (this.colT0 - start) / this.colMs + i;
      if (c && at >= 0 && (!columns[at] || !this.isFill(i))) columns[at] = c;
    });
    if (start > this.colT0) {
      this.prints = pruneBefore(this.prints, start);
      this.printLayer = undefined;
      this.liqs = pruneBefore(this.liqs, start);
    }
    this.colT0 = start;
    this.cols = columns;
    this.bin = last.bin;
    // Fit the restored and live samples together before painting either source.
    this.refreshWindow();
    this.rebuildStrip(last);
    if (!this.viewSet) this.fitView(now, last.p0 + last.bids.length * last.bin / 2, last.bids.length * last.bin / 4);
    this.invalidate();
  }

  /** Merge 1-minute book averages (24 h, from the depth server) into the coarse layer. Live maps only. */
  restoreMinutes(history: BookMinute[]): void {
    if (this.source === 'demo' || history.length === 0) return;
    const bin = this.mins.find(m => m)?.bin ?? history[0]!.bin;
    const merged = new Map<number, BookMinute>();
    for (const m of this.mins) if (m) merged.set(m.t, m);
    for (const m of history) if (m.bin === bin) merged.set(m.t, m);
    const list = [...merged.values()].sort((a, b) => a.t - b.t);
    const newest = list.at(-1)!.t;
    const kept = list.filter(m => m.t >= newest - 24 * 3_600_000);
    const span = minuteStripSpan(kept, bin)!;
    this.minT0 = kept[0]!.t;
    this.minBin = bin;
    this.minTop = span.top;
    this.minRows = span.rows;
    this.mins = [];
    for (const m of kept) this.mins[(m.t - this.minT0) / MINUTE_MS] = m;
    this.minStrip.width = Math.floor(24 * 3_600_000 / MINUTE_MS) + 1;
    this.minStrip.height = span.rows;
    this.minKey = '';
    if (this.refreshWindow() && this.cols.some(c => c)) this.rebuildStrip();
    this.invalidate();
  }

  /** Newest minute held, or null: the `after` for the next refresh. */
  lastMinute(): number | null {
    return this.mins.length ? this.minT0 + (this.mins.length - 1) * MINUTE_MS : null;
  }

  firstSecond(): number | null {
    const i = this.cols.findIndex(c => c);
    return i < 0 ? null : this.colT0 + i * this.colMs;
  }

  /** Minutes on screen that lie before the first 1 s column (the part the coarse layer draws). */
  private visibleMinutes(t0: number, t1: number): BookMinute[] {
    const first = this.firstSecond() ?? Infinity;
    return this.mins.filter((m): m is BookMinute => !!m && m.t + MINUTE_MS > t0 && m.t < t1 && m.t < first);
  }

  private paintMinutes(): void {
    const key = `${this.win.lo}|${this.win.hi}`;
    if (!this.minRows || key === this.minKey) return;
    this.minKey = key;
    this.minCtx.clearRect(0, 0, this.minStrip.width, this.minStrip.height);
    for (let i = 0; i < this.mins.length; i++) {
      const m = this.mins[i];
      if (!m) continue;
      const img = this.minCtx.createImageData(1, this.minRows);
      paintMinuteColumn(img.data, m, this.minTop, this.minRows, this.win);
      this.minCtx.putImageData(img, i, 0);
    }
  }

  private drawMinutes(g: CanvasRenderingContext2D, p: Plot): void {
    if (!this.minRows || this.mins.length === 0) return;
    const v = this.view;
    const span = minuteDrawSpan(v, this.minT0, this.lastMinute(), this.firstSecond());
    if (!span) return;
    this.paintMinutes();
    const sx0 = (span.t0 - this.minT0) / MINUTE_MS, sx1 = (span.t1 - this.minT0) / MINUTE_MS;
    const sy0 = (this.minTop - v.p1) / this.minBin, sy1 = (this.minTop - v.p0) / this.minBin;
    const fy = p.h / (sy1 - sy0);
    const cy0 = Math.max(0, sy0), cy1 = Math.min(this.minRows, sy1);
    if (cy1 <= cy0 || sx1 <= sx0) return;
    const x0 = this.xOf(span.t0), x1 = this.xOf(span.t1);
    g.imageSmoothingEnabled = (x1 - x0) / (sx1 - sx0) < 1 || fy < 1;
    g.imageSmoothingQuality = 'high';
    g.globalAlpha = 0.82;
    g.drawImage(this.minStrip, sx0, cy0, sx1 - sx0, cy1 - cy0, x0, p.t + (cy0 - sy0) * fy, x1 - x0, (cy1 - cy0) * fy);
    g.globalAlpha = 1;
  }

  private initView(c: GridColumn): void {
    this.fitView(c.t + this.colMs, c.p0 + c.bids.length * c.bin / 2, c.bids.length * c.bin / 4);
  }

  /** `newest` is where the data ends; the window sits LIVE_MARGIN of its span past it. */
  private fitView(newest: number, fallback: number, fallbackHalf: number): void {
    const { t0, t1 } = liveWindow(newest, this.timeWindow);
    const { p0, p1 } = this.fitPrices(t1, this.lastPrice || this.candles.at(-1)?.c || fallback, fallbackHalf);
    this.view = { t0, t1, p0, p1 };
    this.viewSet = true;
  }

  private fitPrices(t1: number, anchor: number, fallbackHalf: number) {
    let low = anchor, high = anchor, visible = false;
    const { bars, ms } = this.drawn(this.timeWindow);
    const averages = this.layers.sma ? this.averages(bars, ms) : null;
    for (const [i, bar] of bars.entries()) {
      if (bar.t + ms <= t1 - this.timeWindow || bar.t >= t1) continue;
      low = Math.min(low, bar.l, averages?.[i] ?? bar.l);
      high = Math.max(high, bar.h, averages?.[i] ?? bar.h);
      visible = true;
    }
    for (const bar of this.dimHistory(this.timeWindow)) {
      if (bar.t + CANDLE_MS <= t1 - this.timeWindow || bar.t >= t1) continue;
      low = Math.min(low, bar.l);
      high = Math.max(high, bar.h);
      visible = true;
    }
    const mid = (low + high) / 2;
    // Windows up to 5 minutes move little: the floor is 8 bins (4 each side), not ~0.3-0.75 % of price.
    const tight = this.receivedColumn && candleMsFor(this.timeWindow) < CANDLE_MS ? SHORT_MIN_BINS * this.bin / 2 : 0;
    const half = visible ? Math.max((high - low) * .8, tight || mid * .003)
      : tight || Math.min(fallbackHalf, mid * .0075);
    let p0 = mid - half, p1 = mid + half;
    // Up to 5 minutes the fit comes from the bars and trades in view; levels draw only if they land inside it.
    if (this.layers.levels && candleMsFor(this.timeWindow) >= CANDLE_MS) {
      const reach = anchor * NEARBY_LEVEL_DISTANCE;
      let below = -Infinity, above = Infinity;
      for (const level of this.levels) {
        const offset = level.price - anchor;
        if (level.type === 'wall' || Math.abs(offset) > reach) continue;
        if (offset < 0) below = Math.max(below, level.price);
        if (offset > 0) above = Math.min(above, level.price);
      }
      const pad = anchor * .0006;
      if (below !== -Infinity) {
        low = Math.min(low, below);
        p0 = Math.min(p0, below - pad);
      }
      if (above !== Infinity) {
        high = Math.max(high, above);
        p1 = Math.max(p1, above + pad);
      }
    }
    return { low, high, p0: Math.max(0, p0), p1 };
  }

  /**
   * The candles to draw for a window: the 1-minute series, or the 5-second ones (as is, or merged to 15 s), by
   * `candleMsFor`. `ms` is the drawn bar size.
   */
  private drawn(windowMs: number): { bars: Candle[]; ms: number } {
    const ms = candleMsFor(windowMs);
    if (ms > CANDLE_MS) {
      const m = this.mergedLong, src = this.candles, last = src.at(-1);
      // The 1-minute series arrives as a fresh array, and its live bar can change in place: key on both.
      if (m && m.ms === ms && m.src === src && m.len === src.length && m.last === last && m.lastC === last?.c &&
          m.lastH === last?.h && m.lastL === last?.l && m.lastV === last?.v) return { bars: m.bars, ms };
      const bars = longerCandles(src, ms);
      this.mergedLong = { ms, src, len: src.length, last, lastC: last?.c, lastH: last?.h, lastL: last?.l, lastV: last?.v, bars };
      return { bars, ms };
    }
    // No short candles (demo, or before the first message): draw the 1-minute series rather than nothing.
    if (ms === CANDLE_MS || !this.shortCandles.length) return { bars: this.candles, ms: CANDLE_MS };
    if (ms === 5_000) return { bars: this.shortCandles, ms };
    const m = this.mergedShort, src = this.shortCandles, last = src.at(-1);
    // The worker sends a fresh array each time, but the page may also mutate in place: key on length and the last bar.
    if (m && m.src === src && m.len === src.length && m.last === last && m.lastC === last?.c && m.lastV === last?.v) return { bars: m.bars, ms };
    const bars = mergeCandles(src, ms);
    this.mergedShort = { src, len: src.length, last, lastC: last?.c, lastV: last?.v, bars };
    return { bars, ms };
  }

  /** The candle size being drawn for the current view (1 minute while there are no short candles). */
  candleMs(): number { return this.drawn(this.view.t1 - this.view.t0).ms; }

  setCandles(c: Candle[], short: Candle[] = []): void {
    this.smaCache = null;
    this.mergedShort = null;
    this.mergedLong = null;
    this.candles = c;
    this.shortCandles = short;
    const last = c.at(-1);
    if (last && this.live && this.autoPrice && this.source === 'live' && (!this.viewSet || !this.fittedCandles && c.length > 1)) {
      this.fitView(this.targetT1 ?? Math.min(Date.now(), last.t + CANDLE_MS), last.c, last.c * .004);
      this.fittedCandles = c.length > 1;
    } else if (this.viewSet && this.live) {
      this.adjustPriceFit();
    }
    this.invalidate();
  }
  // trim() drops old marks when the strip rolls. A new batch only needs its own timestamps checked.
  addPrints(trades: Trade[]): void {
    for (const trade of trades) if (trade.t >= this.colT0) this.prints.push(trade);
    if (this.layers.trades) this.invalidate();
  }
  addLiqs(items: Liq[]): void {
    for (const liq of items) if (liq.t >= this.colT0) this.liqs.push(liq);
    if (this.layers.liquidations) this.invalidate();
  }
  setLevels(l: GradedLevel[], snapshotPrice = 0): void {
    this.levels = l;
    if (snapshotPrice > 0 && Number.isFinite(snapshotPrice)) this.snapshotPrice = snapshotPrice;
    if (!this.viewSet && this.live && this.source === 'live' && this.snapshotPrice > 0) {
      this.fitView(Date.now(), this.snapshotPrice, this.snapshotPrice * .004);
    } else if (this.live) this.adjustPriceFit();
    this.invalidate();
  }
  /** The liquidation map for the coin on screen (null: none published). `generatedMs` null never goes stale. */
  setLiqMap(map: LiqMap | null, share: number | null = null, generatedMs: number | null = null): void {
    this.liq = map ? { map, share, generatedMs } : null;
    this.invalidate();
  }
  /** False for markets the grader does not map: hide the wallet ladder and its readout. */
  setLiqSupported(supported: boolean): void {
    if (this.liqSupported === supported) return;
    this.liqSupported = supported;
    this.invalidate();
  }
  /** Width in CSS px of the ladder at the plot's right edge (0 when it is hidden). */
  ladderWidth(): number {
    const p = this.plot();
    return this.layers.liqmap && this.liq && this.liqSupported && !this.phone && p.w >= LADDER_MIN_PLOT_W ? LADDER_W : 0;
  }
  /** Level hits from the store (any order). */
  setHits(h: Hit[]): void { this.hits = h; this.invalidate(); }

  /** The coin's recent sweeps (any order), drawn as triangles when the Sweeps layer is on. */
  setSweeps(s: readonly Sweep[], coin: Coin = this.sweepCoin): void { this.sweeps = s; this.sweepCoin = coin; this.invalidate(); }

  /** Window to the latest data, keeping the current time span. */
  goLive(fit = false): void {
    this.live = true;
    if (fit) this.autoPrice = true;
    const last = this.lastColumn();
    if (last && this.receivedColumn) {
      if (fit) this.initView(last);
      this.targetT1 = last.t + this.colMs;
    } else if (fit) {
      const candle = this.candles.at(-1);
      const anchor = candle?.c ?? this.snapshotPrice;
      if (anchor > 0) {
        this.targetT1 = null;
        this.fitView(candle ? Math.min(Date.now(), candle.t + CANDLE_MS) : Date.now(), anchor, anchor * .004);
      }
    }
    if (!fit) this.adjustPriceFit(true);
    this.invalidate();
  }

  // ---- strip --------------------------------------------------------------------------------------

  private initStrip(c: GridColumn): void {
    this.sizeStrip(c);
    this.win = autoWindow([c.bids, c.asks]);
  }

  private sizeStrip(c: GridColumn): void {
    const g = stripGeometry(c.bids.length);
    this.stripCap = g.cols;
    // Allocate for observed prices, retaining the full logical time horizon. Grow in steps so one
    // new second doesn't resize the canvas. At the pixel limit use the original centred crop.
    let bottom = c.p0, top = c.p0 + c.bids.length * this.bin;
    for (const col of this.cols) if (col) {
      bottom = Math.min(bottom, col.p0);
      top = Math.max(top, col.p0 + col.bids.length * this.bin);
    }
    const margin = Math.ceil(c.bids.length / 8);
    const rows = Math.ceil((top - bottom) / this.bin) + 2 * margin;
    this.stripRows = Math.min(rows, g.rows);
    this.stripTop = rows <= g.rows ? top + margin * this.bin
      : c.p0 + (c.bids.length + Math.floor((g.rows - c.bids.length) / 2)) * this.bin;
    const width = Math.min(g.cols, 2 ** Math.ceil(Math.log2(Math.max(512, this.cols.length))));
    if (this.strip.width !== width) this.strip.width = width;
    if (this.strip.height !== this.stripRows) this.strip.height = this.stripRows;
  }

  private paintColumn(idx: number, c: GridColumn): void {
    const img = this.sctx.createImageData(1, this.stripRows);
    this.fillPixels(img, 0, 1, c);
    this.sctx.putImageData(img, idx, 0);
  }

  private fillPixels(img: ImageData, x: number, stride: number, c: GridColumn): void {
    const n = c.bids.length;
    const d = img.data;
    const wl = this.win.lo * 0.5;
    const write = heatWriter(this.win.lo, this.win.hi);
    for (let i = 0; i < n; i++) {
      const bid = c.bids[i]!;
      const ask = c.asks[i]!;
      const usd = bid + ask;
      const price = c.p0 + (i + 1) * c.bin;
      const row = Math.round((this.stripTop - price) / this.bin);
      if (row < 0 || row >= this.stripRows) continue;
      const o = (row * stride + x) * 4;
      if (usd <= 0) {
        if (c.reach && (price < c.reach[0] || price - c.bin > c.reach[1])) {
          d[o] = 90; d[o + 1] = 96; d[o + 2] = 104; d[o + 3] = 28;
        }
        continue;
      }
      if (usd <= wl) continue;
      write(d, o, usd, bid >= ask);
      // below the window floor, fade out rather than hard-cut
      const a = usd >= this.win.lo ? 255 : Math.round(255 * Math.max(0, Math.min(1, (usd - wl) / (this.win.lo - wl))));
      d[o + 3] = a;
    }
  }

  /** Recompute the colour window from the columns and prices on screen. True when it moved enough to repaint. */
  private refreshWindow(): boolean {
    this.winAt = this.cols.length;
    const v = this.view;
    const seen = this.viewSet;
    const i0 = seen ? Math.floor((v.t0 - this.colT0) / this.colMs) : 0;
    const i1 = seen ? Math.floor((v.t1 - this.colT0 - 1) / this.colMs) : this.cols.length - 1;
    const cols = this.cols.map((c, i) => (c && !this.isFill(i) ? c : undefined));
    const [pLo, pHi] = seen ? [v.p0, v.p1] : [-Infinity, Infinity];
    const extra = this.visibleMinutes(seen ? v.t0 : -Infinity, seen ? v.t1 : Infinity);
    // The coarse layer is coloured with the same window, so its cells count with the 1 s ones.
    const w = extra.length
      ? visibleWindow([...extra, ...cols.slice(Math.max(0, i0), Math.max(0, i1 + 1))], 0, extra.length + cols.length, pLo, pHi)
      : visibleWindow(cols, i0, i1, pLo, pHi);
    if (w.lo === EMPTY_WINDOW.lo && w.hi === EMPTY_WINDOW.hi) return false; // nothing on screen yet: keep what we have
    const moved = Math.abs(Math.log(w.hi / this.win.hi)) > 0.15 || Math.abs(Math.log(w.lo / this.win.lo)) > 0.15;
    if (moved) this.win = w;
    return moved;
  }

  /** Recompute the colour window about 500 ms after the view stops changing, not on every pointer move. */
  private scheduleWindow(): void {
    // Live, the glide slides t0 and t1 together every frame, so only the span counts; paused, any move counts.
    const v = this.view;
    const sig = this.live ? `live|${Math.round(v.t1 - v.t0)}|${v.p0}|${v.p1}` : `${v.t0}|${v.t1}|${v.p0}|${v.p1}`;
    if (sig === this.winView) return;
    this.winView = sig;
    if (this.winTimer) clearTimeout(this.winTimer);
    this.winTimer = setTimeout(() => {
      this.winTimer = null;
      if (this.refreshWindow()) { this.rebuildStrip(); this.invalidate(); }
    }, WINDOW_DEBOUNCE_MS);
  }

  private rebuildStrip(recentre?: GridColumn): void {
    const first = this.cols.find((c) => c);
    if (!first) return;
    const last = recentre ?? this.lastColumn() ?? first;
    this.sizeStrip(last);
    this.sctx.clearRect(0, 0, this.stripCap, this.stripRows);
    // Bound transient RGBA storage while crossing the canvas API once per tile.
    const tile = Math.max(1, Math.min(128, Math.floor(128 * 1024 / this.stripRows)));
    for (let start = 0; start < this.cols.length; start += tile) {
      const width = Math.min(tile, this.cols.length - start);
      const img = this.sctx.createImageData(width, this.stripRows);
      for (let x = 0; x < width; x++) {
        const c = this.cols[start + x];
        if (c) this.fillPixels(img, x, width, c);
      }
      this.sctx.putImageData(img, start, 0);
    }
  }

  private trim(k: number): void {
    this.cols.splice(0, k);
    this.colT0 += k * this.colMs;
    this.prints = pruneBefore(this.prints, this.colT0);
    this.printLayer = undefined;
    this.liqs = pruneBefore(this.liqs, this.colT0);
    this.rebuildStrip();
  }

  /** True when slot i holds a column cut for a different slot (a hole fill), not a real sample. Derived from
   *  the column's own time, so it stays right after trim() re-bases colT0. */
  private isFill(i: number): boolean {
    const c = this.cols[i];
    return !!c && Math.round((c.t - this.colT0) / this.colMs) !== i;
  }

  private lastColumn(): GridColumn | undefined {
    for (let i = this.cols.length - 1; i >= 0; i--) if (this.cols[i] && !this.isFill(i)) return this.cols[i];
    return undefined;
  }

  /** What the chart can show: oldest candle or heat column, newest heat column end (newest candle end before any column). */
  dataSpan(): DataSpan | null {
    const last = this.lastColumn();
    const firstCol = this.cols.findIndex((c) => c);
    const oldestCol = historyStartTime(firstCol >= 0 ? this.colT0 + firstCol * this.colMs : null, this.mins.length ? this.minT0 : null) ?? Infinity;
    const oldest = Math.min(this.candles[0]?.t ?? Infinity, oldestCol);
    const newestCandle = this.candles.at(-1);
    const newest = last ? last.t + this.colMs : newestCandle ? newestCandle.t + CANDLE_MS : null;
    return newest === null || !Number.isFinite(oldest) ? null : { oldest, newest };
  }

  /** The live right edge for the current span, or null with no data. */
  private liveT1(): number | null {
    const span = this.dataSpan();
    return span ? liveWindow(span.newest, this.view.t1 - this.view.t0).t1 : null;
  }

  // ---- view / layout ------------------------------------------------------------------------------

  private plot(): Plot {
    return { l: 0, t: 0, w: Math.max(1, this.w - this.axisWidth), h: Math.max(1, this.h - AXIS_H) };
  }
  private xOf(t: number) { const p = this.plot(); return p.l + ((t - this.view.t0) / (this.view.t1 - this.view.t0)) * p.w; }
  private yOf(price: number) { const p = this.plot(); return p.t + ((this.view.p1 - price) / (this.view.p1 - this.view.p0)) * p.h; }
  private tAt(x: number) { return this.view.t0 + (x / this.plot().w) * (this.view.t1 - this.view.t0); }
  private pAt(y: number) { return this.view.p1 - (y / this.plot().h) * (this.view.p1 - this.view.p0); }

  private adjustPriceFit(force = false): void {
    if (!this.autoPrice || !this.viewSet) return;
    const price = this.lastPrice || this.candles.at(-1)?.c || this.snapshotPrice;
    if (!price) return;
    const { p0, p1 } = this.view;
    const span = p1 - p0;
    const t1 = this.targetT1 !== null ? liveWindow(this.targetT1, this.view.t1 - this.view.t0).t1 : this.view.t1;
    const next = this.fitPrices(t1, price, price * .004);
    const edge = span * .04;
    if (force || next.low < p0 + edge || next.high > p1 - edge || next.p1 - next.p0 < span * .55) {
      this.view.p0 = next.p0;
      this.view.p1 = next.p1;
    }
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    // The same breakpoint as the phone layout (PHONE_QUERY), so a tablet in portrait can scroll past the map.
    const phone = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY).matches : window.innerWidth < 900;
    this.phone = phone;
    this.dpr = phone ? 1 : window.devicePixelRatio || 1;
    this.canvas.style.touchAction = phone ? 'pan-y' : 'none';
    const root = this.canvas.closest('.map') ?? this.canvas.parentElement;
    this.plotLeft = root ? rect.left - root.getBoundingClientRect().left : 0;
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
        this.autoPrice = false;
        const pa = this.pAt(y);
        const minSpan = this.minPriceSpan(v.t1 - v.t0);
        let k = f;
        if ((v.p1 - v.p0) * k < minSpan) k = minSpan / (v.p1 - v.p0);
        v.p0 = pa - (pa - v.p0) * k; v.p1 = pa + (v.p1 - pa) * k;
      } else {
        const want = Math.min(MAX_SPAN, Math.max(MIN_SPAN, (v.t1 - v.t0) * f));
        const limits = this.dataSpan();
        const fit = (t0: number, t1: number) => limits ? clampTime({ ...v, t0, t1 }, limits, MIN_SPAN, MAX_SPAN) : { ...v, t0, t1 };
        let next: View;
        if (this.live) { // live: the right edge stays at newest + margin
          const span = fit(v.t1 - want, v.t1);
          const win = limits ? liveWindow(limits.newest, span.t1 - span.t0) : { t0: v.t1 - want, t1: v.t1 };
          next = { ...v, ...win };
        } else {
          const ta = this.tAt(x); const k = (ta - v.t0) / (v.t1 - v.t0);
          next = fit(ta - want * k, ta - want * k + want);
        }
        this.timeWindow = next.t1 - next.t0;
        v.t0 = next.t0; v.t1 = next.t1;
        c.dispatchEvent(new Event('map:zoom'));
        if (this.live) { this.adjustPriceFit(true); }
      }
      this.invalidate();
    }, { passive: false });
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      this.mouse = pos(e);
      if (this.viewSet && this.mouse.x > this.plot().w) {
        this.axisDrag = { y: this.mouse.y, view: { ...this.view }, travel: 0 };
        return;
      }
      this.drag = { ...this.mouse, view: { ...this.view }, travel: 0, moved: false };
    });
    c.addEventListener('pointermove', (e) => {
      const before = this.mouse;
      this.mouse = pos(e);
      const a = this.axisDrag;
      if (a) {
        if (before) a.travel += Math.hypot(this.mouse.x - before.x, this.mouse.y - before.y);
        if (a.travel >= CLICK_PX) this.scalePrice(a);
      }
      const d = this.drag;
      if (d) {
        if (before) d.travel += Math.hypot(this.mouse.x - before.x, this.mouse.y - before.y);
        if (!d.moved && d.travel >= CLICK_PX) { d.moved = true; c.style.cursor = 'grabbing'; }
        if (d.moved) this.panTime(d);
      }
      const plot = this.plot();
      setHover(this.mouse.x >= 0 && this.mouse.x <= plot.w && this.mouse.y >= 0 && this.mouse.y <= plot.h
        ? { t: this.tAt(this.mouse.x), source: 'map' } : null);
      this.invalidate();
    });
    const end = (e: PointerEvent) => {
      if (!this.drag && !this.axisDrag) return;
      if (e.type === 'pointerup' && this.drag && !this.drag.moved && this.layers.levels) {
        const { x, y } = pos(e);
        const tag = this.tagBoxes.find(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + TAG_H);
        const level = tag?.tag.levels[0] ?? this.nearestLevel(y);
        if (level) c.dispatchEvent(new CustomEvent('level:inspect', { detail: level.id, bubbles: true }));
      }
      this.drag = null;
      this.axisDrag = null;
      c.style.cursor = 'crosshair';
      c.releasePointerCapture(e.pointerId);
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { this.mouse = null; setHover(null); this.invalidate(); });
    c.addEventListener('dblclick', (e) => {
      if (this.viewSet && pos(e).x > this.plot().w) this.setAutoPrice(true);
      else this.goLive(true);
    });
    c.style.cursor = 'crosshair';
  }

  /** The smallest price span for a time window: 8 bins up to 5 minutes, else 20. */
  private minPriceSpan(windowMs: number): number {
    return (candleMsFor(windowMs) < CANDLE_MS ? SHORT_MIN_BINS : MIN_PRICE_BINS) * this.bin;
  }

  /** Scale price around the view's centre as the pointer drags the axis (down widens), turning auto off. */
  private scalePrice(a: { y: number; view: View }): void {
    const dv = a.view;
    const centre = (dv.p0 + dv.p1) / 2;
    const minSpan = this.minPriceSpan(this.view.t1 - this.view.t0);
    const span = Math.max(minSpan, (dv.p1 - dv.p0) * Math.exp((this.mouse!.y - a.y) * 0.005));
    this.autoPrice = false;
    this.view.p0 = centre - span / 2;
    this.view.p1 = centre + span / 2;
  }

  /** Move the time window with the pointer (price never moves), inside the data limits; pause or resume live. */
  private panTime(d: { x: number; view: View }): void {
    const dv = d.view;
    const dt = ((this.mouse!.x - d.x) / this.plot().w) * (dv.t1 - dv.t0);
    const next = { ...this.view, t0: dv.t0 - dt, t1: dv.t1 - dt };
    const limits = this.dataSpan();
    const clamped = limits ? clampTime(next, limits, MIN_SPAN, MAX_SPAN) : next;
    this.view.t0 = clamped.t0;
    this.view.t1 = clamped.t1;
    const live = this.liveT1();
    if (live === null) return;
    const behind = live - this.view.t1;
    if (this.live && behind >= (CLICK_PX / this.plot().w) * (this.view.t1 - this.view.t0)) {
      this.live = false;
      this.targetT1 = null;
    } else if (!this.live && behind <= this.colMs) {
      this.live = true;
      this.targetT1 = this.lastColumn() ? limits!.newest : null;
    }
  }

  // ---- drawing ------------------------------------------------------------------------------------

  /** Stops the rAF loop while the tab is hidden; data keeps arriving, and one redraw runs on resume. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      clearTimeout(this.fadeTimer); this.fadeTimer = undefined;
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
      const spanNow = this.view.t1 - this.view.t0;
      const goal = liveWindow(this.targetT1, spanNow).t1;
      const gap = goal - this.view.t1;
      if (Math.abs(gap) > spanNow) {
        this.view.t1 = goal; this.view.t0 = goal - spanNow; // bulk load: snap, don't scroll
      } else if (Math.abs(gap) > this.colMs * 0.01 && Math.abs(gap) * this.plot().w * this.dpr > spanNow * .5) {
        const span = this.view.t1 - this.view.t0;
        this.view.t1 += gap * 0.18;
        this.view.t0 = this.view.t1 - span;
        this.invalidate();
      } else if (gap !== 0) {
        const span = this.view.t1 - this.view.t0;
        this.view.t1 = goal; this.view.t0 = goal - span;
      }
    }
    const g = this.ctx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.textAlign = 'left'; g.setLineDash([]); g.globalAlpha = 1;
    g.fillStyle = PALETTE.ink;
    g.fillRect(0, 0, this.w, this.h);
    const ticks = this.layoutPriceAxis(g);
    const p = this.plot();
    g.save();
    g.beginPath(); g.rect(p.l, p.t, p.w, p.h); g.clip();
    this.drawHeat(g, p);
    this.drawBookGap(g, p);
    this.drawHistoryStart(g, p);
    this.drawShortStart(g, p);
    this.drawGrid(g, p, ticks);
    const now = Date.now();
    this.drawBands(g, p, now);
    this.drawCandles(g, p);
    if (this.layers.levels) this.drawLevels(g, p, now); else this.tagBoxes = [];
    this.drawMarks(g, p);
    this.drawLadder(g, p, now);
    this.drawPriceLine(g, p);
    g.restore();
    this.drawAxes(g, p, ticks);
    // The view glides while live and the pointer rests: keep the shared crosshair time in step with the map's own line.
    if (this.mouse && this.mouse.x >= 0 && this.mouse.x <= p.w && this.mouse.y >= 0 && this.mouse.y <= p.h) {
      setHover({ t: this.tAt(this.mouse.x), source: 'map' });
    }
    if (this.mouse && !this.drag?.moved) this.drawCrosshair(g, p);
    else {
      const hover = currentHover();
      if (hover?.source === 'pane' && hover.t >= this.view.t0 && hover.t <= this.view.t1) drawHoverLine(g, this.xOf(hover.t) - p.l, 0, p.h);
    }
    this.publish();
    if (this.viewSet) this.scheduleWindow();

  }

  /** Tell the DOM what changed (legend, status) and the panes where the plot is; at most once per frame. */
  private publish(): void {
    if (this.layers.sma && this.hooks.average) {
      const { bars, ms } = this.drawn(this.view.t1 - this.view.t0);
      const value = this.averages(bars, ms).at(-1) ?? null;
      const key = `${ms}|${value}`;
      if (key !== this.shownAverage) { this.shownAverage = key; this.hooks.average(value, ms); }
    }
    const legend = `${Math.round(this.win.lo)}|${Math.round(this.win.hi)}`;
    if (legend !== this.shownLegend) { this.shownLegend = legend; this.hooks.legend?.(this.win.lo, this.win.hi); }
    const mode = `${this.live}|${this.autoPrice}`;
    if (mode !== this.shownMode) { this.shownMode = mode; this.hooks.mode?.({ live: this.live, autoPrice: this.autoPrice }); }
    const status = this.statusText();
    const key = `${status.text}|${status.tone}`;
    if (key !== this.shownStatus) { this.shownStatus = key; this.hooks.status?.(status.text, status.tone); }
    if (this.hooks.liq) {
      const age = this.liq?.generatedMs != null ? mapAge(this.liq.generatedMs, Date.now()) : { minutes: 0, stale: false };
      const text = this.layers.liqmap && this.liqSupported && this.liq ? skewText(this.liq.map.skew) : null;
      const key = `${text}|${age.stale}|${age.minutes}|${this.liq?.generatedMs != null}`;
      if (key !== this.shownLiq) { this.shownLiq = key; this.hooks.liq({ text, stale: age.stale, minutes: age.minutes, hasTime: this.liq?.generatedMs != null }); }
    }
    const detail: MapViewDetail = { t0: this.view.t0, t1: this.view.t1, plotLeft: this.plotLeft, plotWidth: this.plot().w };
    const last = this.sent;
    if (last && last.t0 === detail.t0 && last.t1 === detail.t1 && last.plotLeft === detail.plotLeft && last.plotWidth === detail.plotWidth) return;
    this.sent = detail;
    window.dispatchEvent(new CustomEvent<MapViewDetail>('map:view', { detail }));
  }

  private statusText(): { text: string; tone: 'ok' | 'warn' | 'idle' } {
    if (!this.live) {
      return { text: this.source === 'demo' ? 'Demo paused, double-click to resume' : 'Paused, double-click to return to live', tone: 'warn' };
    }
    if (this.source === 'demo') return { text: 'Demo', tone: 'idle' };
    if (this.feedAvailable) {
      const partial = { text: 'Live · partial depth history', tone: 'ok' } as const;
      const first = this.firstSecond();
      if (first === null) return partial;
      // A closed, observed minute covers older history even when no second strip exists there.
      for (let t = Math.floor(this.view.t0 / MINUTE_MS) * MINUTE_MS; t < Math.min(first, this.view.t1); t += MINUTE_MS) {
        if (!this.mins[(t - this.minT0) / MINUTE_MS]) return partial;
      }
      const start = Math.floor((Math.max(this.view.t0, first) - this.colT0) / this.colMs);
      const end = Math.min(this.cols.length - 1, Math.floor((this.view.t1 - this.colT0 - 1) / this.colMs)); // the live margin is not missing depth
      for (let i = start; i <= end; i++) {
        if (!this.cols[i]) return { text: 'Live · partial depth history', tone: 'ok' };
      }
      return { text: 'Live', tone: 'ok' };
    }
    const text = this.receivedColumn ? 'Feeds paused' : this.cols.length ? 'Connecting · recent depth' : 'Connecting';
    return { text, tone: 'warn' };
  }

  private drawHeat(g: CanvasRenderingContext2D, p: Plot): void {
    this.drawMinutes(g, p);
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
    g.globalAlpha = 0.82;
    g.drawImage(this.strip, cx0, cy0, cx1 - cx0, cy1 - cy0,
      p.l + (cx0 - sx0) * fx, p.t + (cy0 - sy0) * fy, (cx1 - cx0) * fx, (cy1 - cy0) * fy);
    g.globalAlpha = 1;
  }

  /**
   * The live margin (and any view panned past the data) shows the newest book: the newest heat column stretched from
   * its right edge to the plot's right edge, dimmer than the heat, with a 1 px divider where the real data ends.
   */
  private drawBookGap(g: CanvasRenderingContext2D, p: Plot): void {
    const last = this.lastColumn();
    if (!last || !this.stripRows) return;
    const v = this.view;
    const x = this.xOf(last.t + this.colMs);
    const right = p.l + p.w;
    const from = Math.max(x, p.l);
    if (right - from < 1) return;
    const idx = Math.round((last.t - this.colT0) / this.colMs);
    if (idx < 0 || idx >= this.cols.length) return;
    const sy0 = (this.stripTop - v.p1) / this.bin;
    const sy1 = (this.stripTop - v.p0) / this.bin;
    const fy = p.h / (sy1 - sy0);
    const cy0 = Math.max(0, sy0), cy1 = Math.min(this.stripRows, sy1);
    if (cy1 <= cy0) return;
    g.imageSmoothingEnabled = fy < 1;
    g.globalAlpha = 0.52;
    g.drawImage(this.strip, idx, cy0, 1, cy1 - cy0, from, p.t + (cy0 - sy0) * fy, right - from, (cy1 - cy0) * fy);
    g.globalAlpha = 1;
    if (x >= p.l) {
      g.fillStyle = PALETTE.rule2;
      g.fillRect(Math.floor(x), p.t, 1, p.h);
    }
  }

  /** Mark the first observed book without drawing a pattern through older candles. */
  private drawHistoryStart(g: CanvasRenderingContext2D, p: Plot): void {
    const oldest = historyStartTime(this.firstSecond(), this.mins.length ? this.minT0 : null);
    if (oldest === null || this.view.t0 >= oldest) return;
    const right = Math.min(p.l + p.w, this.xOf(oldest));
    if (right <= p.l) return;
    // Keep candles legible when only a small part of the requested history has been observed.
    if (right < p.l + p.w) {
      g.fillStyle = PALETTE.rule2;
      g.fillRect(Math.floor(right), p.t, 1, p.h);
    }
    g.font = `400 11px ${FONT_UI}`;
    const label = `Book history starts ${istHm(oldest)}`;
    if (g.measureText(label).width + 16 > right - p.l) return;
    g.fillStyle = PALETTE.muted; g.textAlign = 'right'; g.textBaseline = 'top';
    g.fillText(label, right - 8, p.t + 8);
    g.textAlign = 'left';
  }

  /** In a 1m/5m view, say when the page's own short candles begin, if that point is inside the view. */
  private drawShortStart(g: CanvasRenderingContext2D, p: Plot): void {
    const { t0, t1 } = this.view;
    if (candleMsFor(t1 - t0) >= CANDLE_MS) return;
    const first = this.shortCandles[0];
    if (!first || first.t <= t0 || first.t >= t1) return;
    const x = this.xOf(first.t);
    g.font = `400 11px ${FONT_UI}`;
    g.textBaseline = 'top';
    const label = `Candles from ${istHms(first.t)}`;
    const width = g.measureText(label).width;
    const left = x - p.l >= width + 14 ? x - 6 - width : x + 6;
    if (left + width + 4 > p.l + p.w) return;
    g.fillStyle = 'rgb(10 11 13 / 0.85)';
    g.fillRect(left - 4, p.t + 21, width + 8, 17);
    g.fillStyle = PALETTE.muted;
    g.textAlign = 'left';
    g.fillText(label, left, p.t + 24);
  }

  private layoutPriceAxis(g: CanvasRenderingContext2D): PriceTick[] {
    const { p0, p1 } = this.view;
    const step = priceStep(p1 - p0, (this.h - AXIS_H) / 70);
    const ticks: PriceTick[] = [];
    if (step > 0 && Number.isFinite(step)) {
      const digits = Math.max(0, Math.min(20, Math.ceil(-Math.log10(step) - 1e-9)));
      let format = priceFormats.get(digits);
      if (!format) {
        format = new Intl.NumberFormat('en-US', { maximumFractionDigits: digits });
        priceFormats.set(digits, format);
      }
      const start = Math.ceil(p0 / step);
      const count = Math.ceil(p1 / step) - start;
      for (let i = 0; i < count; i++) {
        const price = (start + i) * step;
        ticks.push({ price, label: format.format(price) });
      }
    }
    g.font = `400 11px ${FONT_NUM}`;
    const tickWidth = Math.max(0, ...ticks.map(tick => g.measureText(tick.label).width));
    g.font = `500 11px ${FONT_NUM}`;
    const last = this.lastPrice || this.candles.at(-1)?.c || this.snapshotPrice;
    const tagWidth = Math.max(...[p0, p1, last].map(price => g.measureText(fullPrice(price)).width));
    const width = Math.max(MIN_AXIS_W, Math.min(Math.floor(this.w * .4), Math.ceil(Math.max(tickWidth, tagWidth) + 18)));
    if (width !== this.axisWidth) {
      this.axisWidth = width;
      this.canvas.closest<HTMLElement>('.map')?.style.setProperty('--map-axis-size', `${width}px`);
    }
    return ticks;
  }

  private drawGrid(g: CanvasRenderingContext2D, p: Plot, ticks: PriceTick[]): void {
    const v = this.view;
    g.lineWidth = 1;
    g.strokeStyle = 'rgb(232 234 237 / 0.06)';
    g.beginPath();
    for (const tick of ticks) {
      const y = Math.round(this.yOf(tick.price)) + 0.5;
      g.moveTo(p.l, y); g.lineTo(p.l + p.w, y);
    }
    const stepMs = timeStepMs(v.t1 - v.t0, p.w);
    const off = 330 * 60_000;
    for (let t = Math.ceil((v.t0 + off) / stepMs) * stepMs - off; t < v.t1; t += stepMs) {
      const x = Math.round(this.xOf(t)) + 0.5;
      g.moveTo(x, p.t); g.lineTo(x, p.t + p.h);
    }
    g.stroke();
  }

  /**
   * In a short view, the 1-minute candles that end at or before the first short candle: they fill the left side
   * that the page has no short bars for. The minute holding the first short candle stays empty.
   */
  private dimHistory(windowMs: number): Candle[] {
    const first = this.shortCandles[0];
    if (candleMsFor(windowMs) >= CANDLE_MS || !first) return [];
    return this.candles.filter(c => c.t + CANDLE_MS <= first.t);
  }

  private drawCandles(g: CanvasRenderingContext2D, p: Plot): void {
    const { t0, t1 } = this.view;
    const { bars, ms } = this.drawn(t1 - t0);
    const dim = this.dimHistory(t1 - t0);
    if (dim.length) {
      g.save(); g.globalAlpha = 0.75;
      this.drawBars(g, p, dim, CANDLE_MS);
      g.restore();
    }
    if (bars.length) this.drawBars(g, p, bars, ms);
    if (this.layers.sma) this.drawAverage(g, bars, ms);
  }

  private averages(bars: Candle[], ms: number) {
    if (this.smaCache?.bars !== bars || this.smaCache.ms !== ms) {
      this.smaCache = { bars, ms, values: sma20(bars, ms) };
    }
    return this.smaCache.values;
  }

  private drawAverage(g: CanvasRenderingContext2D, bars: Candle[], ms: number) {
    const values = this.averages(bars, ms);
    const { t0, t1 } = this.view;
    let joined = false;
    g.save();
    g.strokeStyle = PALETTE.sma;
    g.fillStyle = PALETTE.sma;
    g.lineWidth = 1.75;
    g.beginPath();
    for (const [i, bar] of bars.entries()) {
      const t = bar.t + ms / 2;
      if (t < t0 - ms) continue;
      if (t > t1 + ms) break;
      const value = values[i];
      if (value == null) { joined = false; continue; }
      const x = this.xOf(t), y = this.yOf(value);
      if (joined) g.lineTo(x, y);
      else {
        g.moveTo(x, y);
        if (values[i + 1] == null) g.fillRect(x - 1, y - 1, 2, 2);
      }
      joined = true;
    }
    g.stroke();
    g.restore();
  }

  private drawBars(g: CanvasRenderingContext2D, p: Plot, bars: Candle[], ms: number): void {
    const { t0, t1 } = this.view;
    const bodyWidth = Math.max(5, Math.min(22, ms / (t1 - t0) * p.w * .42));
    for (const c of bars) {
      const start = Math.max(t0, c.t), end = Math.min(t1, c.t + ms);
      if (end <= start) continue;
      const bw = Math.max(2, Math.min(bodyWidth, this.xOf(end) - this.xOf(start)));
      const x = this.xOf((start + end) / 2);
      const col = c.c >= c.o ? PALETTE.buy : PALETTE.sell;
      // wick: a dark halo under a light line keeps it legible over bright cells
      g.lineWidth = 3; g.strokeStyle = 'rgb(10 11 13 / 0.85)';
      g.beginPath(); g.moveTo(x, this.yOf(c.h)); g.lineTo(x, this.yOf(c.l)); g.stroke();
      g.lineWidth = 1; g.strokeStyle = col;
      g.beginPath(); g.moveTo(x, this.yOf(c.h)); g.lineTo(x, this.yOf(c.l)); g.stroke();
      // body: dark fill, outlined in the candle colour
      const y0 = this.yOf(Math.max(c.o, c.c)), bh = Math.max(2, Math.abs(this.yOf(c.o) - this.yOf(c.c)));
      // Extend the same dark halo around candle bodies where their outline meets a bright wall.
      g.fillStyle = 'rgb(10 11 13 / 0.9)'; g.fillRect(x - bw / 2 - 1, y0 - 1, bw + 2, bh + 2);
      g.lineWidth = 1.4; g.strokeStyle = col; g.strokeRect(x - bw / 2 + 0.5, y0 + 0.5, bw - 1, bh - 1);
    }
  }

  private drawMarks(g: CanvasRenderingContext2D, p: Plot): void {
    const { t0, t1 } = this.view;
    g.lineWidth = 1.3;
    if (this.layers.trades && this.prints.length) {
      if (PrintLayer.fits(this.prints.length, p, this.dpr)) {
        this.printLayer ??= new PrintLayer();
        this.printLayer.draw(g, this.prints, this.view, p, this.dpr);
      } else {
        this.printLayer = undefined;
        paintPrints(g, this.prints, this.view, p);
      }
    }
    g.globalAlpha = 1;
    const liqs = this.layers.liquidations ? this.liqs : [];
    for (const l of liqs) {
      if (l.t < t0 || l.t > t1) continue;
      const x = this.xOf(l.t), y = this.yOf(l.px);
      if (y < -20 || y > p.h + 20) continue;
      const r = Math.max(2.5, Math.min(7, 0.0045 * Math.sqrt(l.usd)));
      g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath();
      g.fillStyle = l.side === 'long' ? 'rgb(242 71 91 / 0.7)' : 'rgb(31 203 122 / 0.7)';
      g.fill();
      g.lineWidth = 1; g.strokeStyle = PALETTE.text; g.stroke();
    }
    for (const m of this.sweepMarks(p)) { // small first: the larger USD ends up on top
      const { x, y, r } = m, up = m.sweep.side === 'buy', dir = up ? 1 : -1;
      g.beginPath(); g.moveTo(x, y - dir * r); g.lineTo(x + r, y + dir * r * 0.8); g.lineTo(x - r, y + dir * r * 0.8); g.closePath();
      g.fillStyle = up ? PALETTE.buy : PALETTE.sell;
      g.globalAlpha = 0.95; g.fill();
      g.globalAlpha = 1; g.lineWidth = 1.2; g.strokeStyle = PALETTE.ink; g.stroke();
    }
  }

  /** Sweeps in view as drawn: time at x, end price at y, three sizes, larger USD last. */
  private sweepMarks(p: Plot): Array<{ sweep: Sweep; x: number; y: number; r: number }> {
    if (!this.layers.sweeps) return [];
    const { t0, t1 } = this.view;
    const out: Array<{ sweep: Sweep; x: number; y: number; r: number }> = [];
    for (const sweep of this.sweeps) {
      if (sweep.t < t0 || sweep.t > t1 || !Number.isFinite(sweep.pxTo)) continue;
      const y = this.yOf(sweep.pxTo);
      if (y < -20 || y > p.h + 20) continue;
      out.push({ sweep, x: this.xOf(sweep.t), y, r: SWEEP_R[sweepStep(this.sweepCoin, sweep.usd)] });
    }
    return out.sort((a, b) => a.sweep.usd - b.sweep.usd);
  }

  /** Dotted line across the plot at the last price; its tag sits on the axis. */
  private drawPriceLine(g: CanvasRenderingContext2D, p: Plot): void {
    const last = this.lastPrice || this.candles.at(-1)?.c;
    if (!last) return;
    const y = this.yOf(last);
    if (y < 0 || y > p.h) return;
    g.strokeStyle = 'rgb(232 234 237 / 0.55)'; g.lineWidth = 1; g.setLineDash([2, 3]);
    g.beginPath(); g.moveTo(p.l, Math.round(y) + 0.5); g.lineTo(p.l + p.w, Math.round(y) + 0.5); g.stroke();
    g.setLineDash([]);
  }

  private drawLevels(g: CanvasRenderingContext2D, p: Plot, now: number): void {
    const shown: GradedLevel[] = [];
    for (const lv of this.levels) {
      const st = levelStyle(lv.grade);
      const y = Math.round(this.yOf(lv.price)) + 0.5;
      if (y < -10 || y > p.h + 10) continue;
      const yTop = this.yOf(lv.hi), yBot = this.yOf(lv.lo);
      if (yBot - yTop > 2) { // a zone (walls): a faint band under the line
        g.globalAlpha = 0.08;
        g.fillStyle = st.color;
        g.fillRect(p.l, yTop, p.w, yBot - yTop);
      }
      g.setLineDash(st.dash);
      g.beginPath(); g.moveTo(p.l, y); g.lineTo(p.l + p.w, y);
      g.globalAlpha = 1;
      g.strokeStyle = 'rgb(10 11 13 / 0.9)'; g.lineWidth = st.width + 3; g.stroke();
      g.globalAlpha = st.alpha;
      g.strokeStyle = st.color; g.lineWidth = st.width; g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
      shown.push(lv);
    }
    this.drawHits(g, p, now);
    this.drawTags(g, p, shown);
  }

  /** A ring on the level where a print traded, and a dotted hairline from just below it to the bottom edge. */
  private drawHits(g: CanvasRenderingContext2D, p: Plot, now: number): void {
    const { t0, t1 } = this.view;
    g.lineWidth = 1;
    for (const hit of this.hits) {
      if (hit.t < t0 || hit.t > t1) continue;
      const m = hitMark(hit, this.levels, now);
      if (!m) continue;
      const x = this.xOf(m.t), y = this.yOf(m.price);
      if (y < -12 || y > p.h + 12) continue;
      // At 5 Hz the 25 s fade changes by about one alpha byte per frame.
      if (!this.paused && !this.fadeTimer && now - hit.t < HIT_FADE_MS) {
        this.fadeTimer = setTimeout(() => { this.fadeTimer = undefined; this.invalidate(); }, 200);
      }
      g.strokeStyle = m.color; g.globalAlpha = m.alpha;
      g.setLineDash([2, 3]); g.beginPath(); g.moveTo(x, y + 6); g.lineTo(x, p.h); g.stroke(); g.setLineDash([]);
      g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, m.radius, 0, Math.PI * 2); g.stroke(); g.lineWidth = 1;
    }
    g.globalAlpha = 1;
  }

  /** Right-aligned names, each on its own price. Tags whose boxes would overlap merge (recomputed every frame). */
  private drawTags(g: CanvasRenderingContext2D, p: Plot, levels: GradedLevel[]): void {
    this.tagBoxes = [];
    g.textBaseline = 'middle'; g.textAlign = 'left';
    const right = p.l + p.w - this.ladderWidth(); // tags stay left of the ladder
    for (const tag of mergeTags(levels, price => this.yOf(price))) {
      const y = Math.round(tag.y) + 0.5;
      if (y < TAG_H / 2 || y > p.h - TAG_H / 2) continue;
      const priceText = fullPrice(tag.price);
      g.font = `500 11px ${FONT_NUM}`;
      const priceW = g.measureText(priceText).width;
      g.font = `600 12px ${FONT_UI}`;
      const room = Math.max(1, right - p.l - 24 - priceW - 8);
      const nameW = Math.min(g.measureText(tag.name).width, room);
      const width = nameW + 8 + priceW;
      const x = Math.max(p.l + 8, right - 10 - width);
      const half = TAG_H / 2;
      g.fillStyle = 'rgb(10 11 13 / 0.94)'; g.fillRect(x - 6, y - half, width + 12, TAG_H);
      g.fillStyle = tagColor(tag); g.fillRect(x - 6, y - half, 2, TAG_H);
      g.fillStyle = PALETTE.text; g.fillText(tag.name, x, y + 0.5, nameW);
      g.font = `500 11px ${FONT_NUM}`; g.fillText(priceText, x + nameW + 8, y + 0.5, priceW);
      this.tagBoxes.push({ x: x - 6, y: y - half, w: width + 12, tag });
    }
  }

  /** The map's age: stale (past the page's grader threshold) dims the ladder and bands and says so. */
  private liqAge(now: number) {
    return this.liq?.generatedMs != null ? mapAge(this.liq.generatedMs, now) : { minutes: 0, stale: false };
  }

  /** The 3 biggest liquidation zones in view as faint yellow bands across the plot, each with a right-hand label. */
  private drawBands(g: CanvasRenderingContext2D, p: Plot, now: number): void {
    if (!this.layers.liqmap || !this.liq || !this.liqSupported) return;
    const { map } = this.liq;
    const dim = this.liqAge(now).stale ? 0.45 : 1;
    const left = p.l + 8; // labels sit at the left edge: the level tags own the right
    g.font = `600 11px ${FONT_NUM}`; g.textBaseline = 'middle'; g.textAlign = 'left';
    for (const z of topZones(map, this.view.p0, this.view.p1)) {
      const yTop = this.yOf(z.hi), yBot = this.yOf(z.lo);
      const h = Math.max(2, yBot - yTop);
      if (yTop > p.h || yTop + h < 0) continue;
      g.globalAlpha = 0.09 * dim; g.fillStyle = LIQ_COLOR; g.fillRect(p.l, yTop, p.w, h);
      g.globalAlpha = 0.5 * dim; g.fillRect(p.l, Math.round(yTop), p.w, 1); g.fillRect(p.l, Math.round(yTop + h) - 1, p.w, 1);
      g.globalAlpha = dim;
      const label = zoneLabel(z);
      const ly = Math.min(p.h - 8, Math.max(8, yTop + Math.min(h, 16) / 2 + 2));
      const w = g.measureText(label).width;
      g.fillStyle = 'rgb(10 11 13 / 0.85)'; g.fillRect(left - 5, ly - 8, w + 10, 16);
      g.fillStyle = LIQ_COLOR; g.fillText(label, left, ly);
    }
    g.globalAlpha = 1; g.textAlign = 'left';
  }

  /**
   * The ladder at the plot's right edge, left of the price axis: per price row, a yellow liquidation bar (below the
   * price longs, above shorts), a thinner magenta stop bar, a grey-outlined take-profit bar and a short muted
   * entry tick, all growing leftward and sqrt-scaled to the visible maximum.
   */
  private drawLadder(g: CanvasRenderingContext2D, p: Plot, now: number): void {
    this.ladderCache = [];
    g.textBaseline = 'middle'; g.textAlign = 'left';
    const lw = this.ladderWidth();
    if (!lw || !this.liq) return;
    const { map, share } = this.liq;
    const age = this.liqAge(now);
    const x0 = p.l + p.w - lw;
    const rows = ladderRows(map, this.view.p0, this.view.p1, price => this.yOf(price));
    this.ladderCache = rows;
    const scale = ladderScale(rows);
    const barMax = lw - 10;
    g.save();
    g.beginPath(); g.rect(x0, p.t, lw, p.h); g.clip();
    g.fillStyle = 'rgb(10 11 13 / 0.8)'; g.fillRect(x0, p.t, lw, p.h);
    if (age.stale) g.globalAlpha = 0.4;
    const xr = p.l + p.w;
    for (const r of rows) {
      const top = Math.min(r.yTop, r.yBot), height = Math.abs(r.yBot - r.yTop);
      const h = Math.max(1, height - (height > 4 ? 1 : 0));
      const mid = top + height / 2;
      const liq = liqOf(r), stop = stopOf(r), tp = tpOf(r), entry = entryOf(r);
      if (tp > 0) {
        const len = barLen(tp, scale.bars, barMax);
        g.strokeStyle = TP_COLOR; g.lineWidth = 1;
        g.strokeRect(xr - len + 0.5, mid - Math.max(1, h * 0.35) + 0.5, Math.max(1, len - 1), Math.max(1, h * 0.7) - 1);
      }
      if (liq > 0) {
        g.fillStyle = LIQ_COLOR;
        g.fillRect(xr - barLen(liq, scale.bars, barMax), top + (height - h) / 2, barLen(liq, scale.bars, barMax), h);
      }
      if (stop > 0) {
        const sh = Math.max(1.5, h * 0.4), len = barLen(stop, scale.bars, barMax);
        g.fillStyle = STOP_COLOR; g.fillRect(xr - len, mid - sh / 2, len, sh);
      }
      if (entry > 0) {
        const eh = Math.max(2, Math.min(4, h * 0.3)), len = barLen(entry, scale.entries, barMax * 0.7);
        g.fillStyle = ENTRY_COLOR; g.fillRect(xr - len, mid - eh / 2, len, eh);
      }
    }
    g.globalAlpha = 1;
    g.restore();
    g.fillStyle = PALETTE.rule2; g.fillRect(x0, p.t, 1, p.h);
    // caption (a backing so bars never run under the text)
    g.fillStyle = 'rgb(10 11 13 / 0.92)'; g.fillRect(x0 + 1, p.t, lw - 1, age.stale ? 40 : 28);
    g.font = `500 10px ${FONT_UI}`; g.fillStyle = PALETTE.muted;
    const [first, second] = ladderCaption(share).split(' · ');
    g.fillText(first!, x0 + 7, p.t + 9, lw - 12);
    if (second) g.fillText(second, x0 + 7, p.t + 21, lw - 12);
    if (age.stale) { g.fillStyle = PALETTE.breaks; g.fillText(`stale ${age.minutes} min`, x0 + 7, p.t + 33, lw - 12); }
    if (!rows.some(r => liqOf(r) > 0)) {
      const y = p.t + (age.stale ? 45 : 33);
      g.fillStyle = 'rgb(10 11 13 / 0.92)'; g.fillRect(x0 + 1, y - 6, lw - 1, 24);
      g.fillStyle = PALETTE.muted; g.fillText('no liquidations', x0 + 7, y, lw - 12); g.fillText('in view · grey = entries', x0 + 7, y + 12, lw - 12);
    }
  }

  private drawAxes(g: CanvasRenderingContext2D, p: Plot, ticks: PriceTick[]): void {
    g.fillStyle = PALETTE.rule; g.fillRect(p.w, 0, 1, this.h);
    g.font = `400 11px ${FONT_NUM}`;
    g.fillStyle = PALETTE.muted;
    g.textBaseline = 'middle'; g.textAlign = 'left';
    for (const tick of ticks) {
      const y = this.yOf(tick.price);
      if (y < 8 || y > p.h - 8) continue;
      g.fillText(tick.label, p.w + 10, y, this.axisWidth - 16);
    }
    // last price tag
    const last = this.lastPrice || this.candles.at(-1)?.c;
    if (last) {
      const y = Math.round(this.yOf(last)) + 0.5;
      if (y > 0 && y < p.h) {
        g.fillStyle = PALETTE.text; g.fillRect(p.w + 2, y - 10, this.axisWidth - 4, 20);
        g.fillStyle = PALETTE.ink; g.font = `500 11px ${FONT_NUM}`;
        g.fillText(fullPrice(last), p.w + 8, y + 0.5, this.axisWidth - 16);
      }
    }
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

  /** The sweep mark nearest the pointer within 8 px (the larger USD on a tie). */
  private sweepAt(x: number, y: number): Sweep | null {
    let best: Sweep | null = null, bd = SWEEP_HOVER_PX + 1e-9;
    for (const m of this.sweepMarks(this.plot())) {
      const d = Math.hypot(m.x - x, m.y - y);
      if (d <= bd) { bd = d; best = m.sweep; } // later marks are larger, so `<=` lets them win ties
    }
    return best;
  }

  /** A small box by the pointer: rows of text, or label and value pairs. */
  private drawTip(g: CanvasRenderingContext2D, p: Plot, m: { x: number; y: number }, rows: Array<[string, string, boolean]>): void {
    const font = (bold: boolean) => `${bold ? 600 : 400} 11px ${FONT_NUM}`;
    // The box is never wider than the plot: a long single line wraps at word breaks.
    const avail = Math.max(40, p.w - 8) - 24;
    const lines: Array<[string, string, boolean]> = [];
    for (const [a, b, bold] of rows) {
      if (b) { lines.push([a, b, bold]); continue; }
      g.font = font(bold);
      let cur = '';
      for (const word of a.split(' ')) {
        const next = cur ? `${cur} ${word}` : word;
        if (cur && g.measureText(next).width > avail) { lines.push([cur, '', bold]); cur = word; } else cur = next;
      }
      lines.push([cur, '', bold]);
    }
    let lw = 0, vw = 0;
    for (const [a, b, bold] of lines) { g.font = font(bold); lw = Math.max(lw, g.measureText(a).width); g.font = font(false); vw = Math.max(vw, g.measureText(b).width); }
    const bw = Math.min(lw + (vw ? vw + 12 : 0) + 24, p.w - 8), bh = lines.length * 18 + 12;
    let bx = m.x + 16, by = m.y + 16;
    if (bx + bw > p.w - 4) bx = m.x - 16 - bw;
    if (by + bh > p.h - 4) by = m.y - 16 - bh;
    bx = Math.max(4, bx);
    g.fillStyle = 'rgb(17 19 23 / 0.94)'; g.fillRect(bx, by, bw, bh);
    g.strokeStyle = PALETTE.rule2; g.lineWidth = 1; g.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    g.textBaseline = 'middle'; g.textAlign = 'left';
    lines.forEach(([a, b, bold], i) => {
      const yy = by + 15 + i * 18;
      g.font = font(bold); g.fillStyle = bold || b ? PALETTE.text : PALETTE.muted; g.fillText(a, bx + 12, yy, bw - 24);
      if (b) { g.font = font(false); g.fillStyle = PALETTE.text; g.fillText(b, bx + 24 + lw, yy); }
    });
  }

  private drawCrosshair(g: CanvasRenderingContext2D, p: Plot): void {
    const m = this.mouse!;
    if (m.x < 0 || m.x > p.w || m.y < 0 || m.y > p.h) return;
    drawHoverLine(g, m.x, 0, p.h);
    g.save();
    g.strokeStyle = HOVER_STROKE; g.lineWidth = 1; g.setLineDash([3, 4]);
    g.beginPath(); g.moveTo(0, Math.round(m.y) + 0.5); g.lineTo(this.w, Math.round(m.y) + 0.5); g.stroke();
    g.restore();
    const price = this.pAt(m.y), t = this.tAt(m.x);
    g.font = `500 11px ${FONT_NUM}`; g.textBaseline = 'middle';
    g.fillStyle = PALETTE.text; g.fillRect(p.w + 2, m.y - 10, this.axisWidth - 4, 20);
    g.fillStyle = PALETTE.ink; g.textAlign = 'left';
    g.fillText(fullPrice(price), p.w + 8, m.y + 0.5, this.axisWidth - 16);
    if (this.phone) {
      const tag = istHover(t, this.view.t1 - this.view.t0);
      const half = tag.length > 5 ? 38 : 30;
      g.fillStyle = PALETTE.text; g.fillRect(m.x - half, p.h - 20, half * 2, 20);
      g.fillStyle = PALETTE.ink; g.textAlign = 'center';
      g.fillText(tag, m.x, p.h - 9.5);
      g.textAlign = 'left';
    }

    // the liquidation ladder: its row under the pointer replaces the plain tooltip
    const ladW = this.ladderWidth();
    if (ladW && m.x >= p.w - ladW) {
      const row = this.ladderCache.find(r => m.y >= Math.min(r.yTop, r.yBot) && m.y <= Math.max(r.yTop, r.yBot));
      if (row) {
        this.drawTip(g, p, m, rowTipRows(row, fullPrice));
        return;
      }
    }
    // a sweep under the pointer, or a merged tag, replaces the plain tooltip
    const near = this.sweepAt(m.x, m.y);
    if (near) {
      const note = noteFor({ ...near, kind: 'sweep' }, this.sweepCoin);
      this.drawTip(g, p, m, [[note.bold, '', true], [note.rest.replace(/^, /, '').trim(), '', false], [istHover(near.t, this.view.t1 - this.view.t0), '', false]]);
      return;
    }
    const tagged = this.tagBoxes.find(b => b.tag.levels.length > 1 && m.x >= b.x && m.x <= b.x + b.w && m.y >= b.y && m.y <= b.y + TAG_H);
    if (tagged) {
      this.drawTip(g, p, m, tagged.tag.levels.map(l => [levelName(l), fullPrice(l.price), false] as [string, string, boolean]));
      return;
    }

    // tooltip: price, resting USD at the cell, nearest level
    const ci = Math.floor((t - this.colT0) / this.colMs);
    const col = this.isFill(ci) ? undefined : this.cols[ci];
    let heat = col ? '—' : 'No depth sample';
    let coarse: BookMinute | undefined;
    if (!col && this.mins.length && t < (this.firstSecond() ?? Infinity)) {
      coarse = this.mins[Math.floor((t - this.minT0) / MINUTE_MS)];
      if (coarse) {
        const bi = Math.floor((price - coarse.p0) / coarse.bin + 1e-9);
        const bid = coarse.bids[bi] ?? 0, ask = coarse.asks[bi] ?? 0;
        heat = bid + ask > 0 ? `${fmtUsd(bid + ask)} ${bid >= ask ? 'bid' : 'ask'}` : '—';
      }
    }
    if (col) {
      const bi = Math.floor((price - col.p0) / col.bin + 1e-9);
      const usd = (col.bids[bi] ?? 0) + (col.asks[bi] ?? 0);
      if (usd > 0) heat = `${fmtUsd(usd)} ${(col.bids[bi] ?? 0) >= (col.asks[bi] ?? 0) ? 'bid' : 'ask'}`;
    }
    const lv = this.layers.levels ? this.nearestLevel(m.y) : null;
    const rows: Array<[string, string, string]> = [
      ['Price', fullPrice(price), PALETTE.text],
      ['Resting', heat, PALETTE.text],
    ];
    if (coarse) rows.push(['Source', '1-min average', PALETTE.text]);
    if (col?.archivedVenues) rows.push(['History', `${col.archivedVenues} venue${col.archivedVenues === 1 ? '' : 's'}`, PALETTE.text]);
    if (lv) rows.push([levelName(lv), '', PALETTE.text]);
    g.font = `400 11px ${FONT_NUM}`;
    const lw = Math.max(...rows.map((r) => g.measureText(r[0]).width));
    const vw = Math.max(...rows.map((r) => g.measureText(r[1]).width));
    const bw = lw + vw + 36, bh = rows.length * 18 + 12;
    let bx = m.x + 16, by = m.y + 16;
    if (bx + bw > p.w - 4) bx = m.x - 16 - bw;
    if (by + bh > p.h - 4) by = m.y - 16 - bh;
    bx = Math.max(4, bx);
    g.fillStyle = 'rgb(17 19 23 / 0.94)'; g.fillRect(bx, by, bw, bh);
    g.strokeStyle = PALETTE.rule2; g.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    g.textBaseline = 'middle';
    rows.forEach((r, i) => {
      const yy = by + 15 + i * 18;
      g.fillStyle = PALETTE.muted; g.fillText(r[0], bx + 12, yy);
      if (r[1]) { g.fillStyle = r[2]; g.fillText(r[1], bx + 24 + lw, yy); }
    });
  }
}
