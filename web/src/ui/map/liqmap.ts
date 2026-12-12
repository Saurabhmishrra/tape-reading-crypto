import { fmtUsd } from '../../util/format';
import { STALE_AFTER_MIN } from '../../config';
import type { LiqMap, LiqSkew } from '../../types';

/** Pure maths for the liquidation ladder, bands and header readout (no canvas, no DOM). */

export const LADDER_W = 96;
export const LADDER_MIN_PLOT_W = 420;
export const MIN_ROW_PX = 3;
export const ZONE_HALF_BINS = 3; // a zone reaches at most this many bins either side of its peak
export const ZONE_EDGE_SHARE = 0.2; // and only over bins holding at least this share of the peak bin
export const ZONE_MIN_SHARE = 0.05;
export const ZONE_MAX = 3;
export const LIQ_COINS = ['BTC', 'ETH'] as const;

export const LIQ_COLOR = '#FFD43B';
export const STOP_COLOR = '#E879F9';
export const TP_COLOR = '#9AA1A9';
export const ENTRY_COLOR = '#9AA3AD';

const ARRAYS = ['long_liq', 'short_liq', 'long_stop', 'short_stop', 'long_tp', 'short_tp', 'long_entry', 'short_entry'] as const;
const SKEW_KEYS = ['long_usd', 'short_usd', 'long_upnl_usd', 'short_upnl_usd', 'long_in_profit_usd', 'short_in_profit_usd',
  'long_wallets', 'short_wallets'] as const;

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** A well-formed map, or null. Never throws; any doubt drops the whole map (the page works without it). */
export function parseLiqMap(raw: unknown): LiqMap | null {
  try {
    if (!raw || typeof raw !== 'object') return null;
    const m = raw as Record<string, unknown>;
    if (!num(m.bin) || !(m.bin > 0) || !num(m.p0) || !num(m.n) || !Number.isInteger(m.n) || m.n < 1 || m.n > 20_000) return null;
    const out: Record<string, unknown> = { bin: m.bin, p0: m.p0, n: m.n, range: num(m.range) ? m.range : 0 };
    for (const key of ARRAYS) {
      const a = m[key];
      if (!Array.isArray(a) || a.length !== m.n) return null;
      const copy = new Array<number>(m.n);
      for (let i = 0; i < m.n; i++) {
        const v = a[i];
        if (!num(v) || v < 0) return null;
        copy[i] = v;
      }
      out[key] = copy;
    }
    const s = m.skew;
    if (!s || typeof s !== 'object') return null;
    const skew: Record<string, number> = {};
    for (const key of SKEW_KEYS) {
      const v = (s as Record<string, unknown>)[key];
      if (!num(v)) return null;
      skew[key] = v;
    }
    out.skew = skew;
    return out as unknown as LiqMap;
  } catch {
    return null;
  }
}

const parsed = new WeakMap<object, LiqMap | null>();
/** `parseLiqMap`, remembered per input object: the page re-reads the same levels file on every tick. */
export function parseLiqMapCached(raw: unknown): LiqMap | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!parsed.has(raw)) parsed.set(raw, parseLiqMap(raw));
  return parsed.get(raw) ?? null;
}

/** The map the page may draw for a coin: only BTC and ETH carry one. */
export const isLiqCoin = (coin: string) => (LIQ_COINS as readonly string[]).includes(coin);

export interface Channels {
  longLiq: number; shortLiq: number; longStop: number; shortStop: number;
  longTp: number; shortTp: number; longEntry: number; shortEntry: number;
}
export interface LadderRow extends Channels {
  /** Price range of the row, low and high edge. */
  lo: number; hi: number;
  /** Row top and bottom in plot pixels (y grows downward). */
  yTop: number; yBot: number;
}

const empty = (): Channels => ({ longLiq: 0, shortLiq: 0, longStop: 0, shortStop: 0, longTp: 0, shortTp: 0, longEntry: 0, shortEntry: 0 });

/**
 * The ladder's rows for a view. Each bin keeps its own row while it is at least `minRowPx` tall; zoomed out,
 * whole groups of bins merge so a row is never thinner than `minRowPx` pixels. Groups align to bin index
 * multiples, so rows do not jitter as the view slides. `yOf` maps price to plot pixels.
 */
export function ladderRows(map: LiqMap, p0: number, p1: number, yOf: (price: number) => number, minRowPx = MIN_ROW_PX): LadderRow[] {
  if (!(p1 > p0)) return [];
  const binPx = Math.abs(yOf(map.p0 + map.bin) - yOf(map.p0));
  const group = Math.max(1, Math.ceil(minRowPx / Math.max(binPx, 1e-6)));
  const first = Math.max(0, Math.floor((p0 - map.p0) / map.bin));
  const last = Math.min(map.n - 1, Math.floor((p1 - map.p0) / map.bin));
  const rows: LadderRow[] = [];
  for (let g = Math.floor(first / group) * group; g <= last; g += group) {
    const c = empty();
    const i0 = Math.max(0, g), i1 = Math.min(map.n - 1, g + group - 1);
    for (let i = i0; i <= i1; i++) {
      c.longLiq += map.long_liq[i]!; c.shortLiq += map.short_liq[i]!;
      c.longStop += map.long_stop[i]!; c.shortStop += map.short_stop[i]!;
      c.longTp += map.long_tp[i]!; c.shortTp += map.short_tp[i]!;
      c.longEntry += map.long_entry[i]!; c.shortEntry += map.short_entry[i]!;
    }
    const lo = map.p0 + i0 * map.bin, hi = map.p0 + (i1 + 1) * map.bin;
    rows.push({ ...c, lo, hi, yTop: yOf(hi), yBot: yOf(lo) });
  }
  return rows;
}

export const liqOf = (r: Channels) => r.longLiq + r.shortLiq;
export const stopOf = (r: Channels) => r.longStop + r.shortStop;
export const tpOf = (r: Channels) => r.longTp + r.shortTp;
export const entryOf = (r: Channels) => r.longEntry + r.shortEntry;

export interface LadderScale { bars: number; entries: number }
/** The visible maxima: liquidations, stops and take-profits share one scale, entries have their own. */
export function ladderScale(rows: readonly Channels[]): LadderScale {
  let bars = 0, entries = 0;
  for (const r of rows) {
    bars = Math.max(bars, liqOf(r), stopOf(r), tpOf(r));
    entries = Math.max(entries, entryOf(r));
  }
  return { bars, entries };
}

/** Bar length in px: sqrt of the share of the visible max, so mid-size rows stay visible beside a giant. */
export function barLen(usd: number, max: number, maxPx: number): number {
  if (!(usd > 0) || !(max > 0)) return 0;
  return maxPx * Math.sqrt(Math.min(1, usd / max));
}

export interface LiqZone { lo: number; hi: number; usd: number; side: 'long' | 'short' | 'mixed' }

/**
 * Liquidation zones around peaks: the biggest bin in view seeds a zone, which takes in neighbouring bins holding at
 * least `edge` of the peak bin, at most `half` bins either side; then the next biggest bin not yet used, and so on.
 * Real books spread liquidations thinly over many bins, so merging every nearby bin would paint bands hundreds of
 * dollars tall. Only bins whose range intersects `[pLo, pHi]` count; zones spanning both sides are labelled mixed. Zones come back in price order.
 */
export function liqZones(map: LiqMap, pLo: number, pHi: number, half = ZONE_HALF_BINS, edge = ZONE_EDGE_SHARE): LiqZone[] {
  const first = Math.max(0, Math.floor((pLo - map.p0) / map.bin));
  const last = Math.min(map.n - 1, Math.floor((pHi - map.p0) / map.bin));
  const usd = (i: number) => map.long_liq[i]! + map.short_liq[i]!;
  const peaks: number[] = [];
  for (let i = first; i <= last; i++) if (usd(i) > 0) peaks.push(i);
  peaks.sort((x, y) => usd(y) - usd(x) || x - y);
  const taken = new Set<number>();
  const zones: LiqZone[] = [];
  for (const peak of peaks) {
    if (taken.has(peak)) continue;
    const floor = edge * usd(peak);
    const fits = (i: number) => i >= first && i <= last && Math.abs(i - peak) <= half && !taken.has(i) && usd(i) > 0 && usd(i) >= floor;
    let a = peak, b = peak;
    while (fits(a - 1)) a--;
    while (fits(b + 1)) b++;
    let long = 0, short = 0;
    for (let i = a; i <= b; i++) { long += map.long_liq[i]!; short += map.short_liq[i]!; taken.add(i); }
    zones.push({ lo: map.p0 + a * map.bin, hi: map.p0 + (b + 1) * map.bin, usd: long + short, side: long && short ? 'mixed' : long ? 'long' : 'short' });
  }
  return zones.sort((x, y) => x.lo - y.lo);
}

/** Total liquidation notional inside the view. */
export function visibleLiqTotal(map: LiqMap, pLo: number, pHi: number): number {
  const first = Math.max(0, Math.floor((pLo - map.p0) / map.bin));
  const last = Math.min(map.n - 1, Math.floor((pHi - map.p0) / map.bin));
  let t = 0;
  for (let i = first; i <= last; i++) t += map.long_liq[i]! + map.short_liq[i]!;
  return t;
}

/** The biggest zones in view, each at least `minShare` of the visible liquidation total, largest first. */
export function topZones(map: LiqMap, pLo: number, pHi: number, max = ZONE_MAX, minShare = ZONE_MIN_SHARE): LiqZone[] {
  const total = visibleLiqTotal(map, pLo, pHi);
  if (!(total > 0)) return [];
  return liqZones(map, pLo, pHi).filter(z => z.usd >= total * minShare).sort((a, b) => b.usd - a.usd).slice(0, max);
}

export const zoneLabel = (z: LiqZone) => `${z.side === 'mixed' ? 'Mixed' : z.side === 'long' ? 'Longs' : 'Shorts'} liq ${fmtUsd(z.usd)}`;

/** "HL longs $1.1B · shorts $0.9B · in profit 62% / 41%". Null without positions. */
export function skewText(skew: LiqSkew): string | null {
  if (!(skew.long_usd > 0) && !(skew.short_usd > 0)) return null;
  const pct = (part: number, whole: number) => whole > 0 ? `${Math.round(100 * part / whole)}%` : '—';
  const big = (v: number) => (v >= 1e8 && v < 1e9 ? '$' + (v / 1e9).toFixed(1) + 'B' : fmtUsd(v)); // $0.9B, not $900.0M
  return `HL longs ${big(skew.long_usd)} · shorts ${big(skew.short_usd)} · in profit ${pct(skew.long_in_profit_usd, skew.long_usd)} / ${pct(skew.short_in_profit_usd, skew.short_usd)}`;
}

/** "HL positions · 23% of OI" */
export const ladderCaption = (share: number | null) =>
  share !== null && Number.isFinite(share) && share > 0 ? `HL positions · ${Math.round(share * 100)}% of OI` : 'HL positions';

/** Minutes old, and whether it is past the page's grader-stale threshold. */
export function mapAge(generatedMs: number, now: number): { minutes: number; stale: boolean } {
  const minutes = Math.max(0, Math.floor((now - generatedMs) / 60_000));
  return { minutes, stale: now - generatedMs > STALE_AFTER_MIN * 60_000 };
}

/** The tooltip rows for a ladder row: price range, then only the channels that hold something. */
export function rowTipRows(r: LadderRow, fmtPrice: (p: number) => string): Array<[string, string, boolean]> {
  const rows: Array<[string, string, boolean]> = [[`${fmtPrice(r.lo)} – ${fmtPrice(r.hi)}`, '', true]];
  const add = (label: string, usd: number) => { if (usd > 0) rows.push([label, fmtUsd(usd), false]); };
  add('Long liq', r.longLiq); add('Short liq', r.shortLiq);
  add('Stops (longs)', r.longStop); add('Stops (shorts)', r.shortStop);
  add('Take-profit (longs)', r.longTp); add('Take-profit (shorts)', r.shortTp);
  add('Long entries', r.longEntry); add('Short entries', r.shortEntry);
  if (rows.length === 1) rows.push(['Nothing tracked here', '', false]);
  return rows;
}

/**
 * A synthetic map for the demo: liquidation ridges below (longs) and above (shorts) the price, stops just inside
 * them, and entries piled around the price. Deterministic.
 */
export function syntheticLiqMap(price: number, bin: number): LiqMap {
  const n = 320;
  const p0 = Math.floor(price * 0.92 / bin) * bin;
  const mk = () => new Array<number>(n).fill(0);
  const m: Record<string, number[]> = {};
  for (const k of ARRAYS) m[k] = mk();
  let s = 12345;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const ridge = (arr: number[], centreBin: number, width: number, usd: number) => {
    for (let i = 0; i < n; i++) {
      const d = (i - centreBin) / width;
      const v = usd * Math.exp(-d * d) * (0.5 + rnd());
      if (v > usd * 0.02) arr[i]! += Math.round(v);
    }
  };
  const at = (frac: number) => Math.round((price * (1 + frac) - p0) / bin);
  const priceBin = at(0);
  const span = (frac: number) => Math.max(1, Math.round(price * frac / bin));
  // Zones sit within about half a percent of the price, so the demo's narrow window shows them.
  for (const [frac, usd] of [[-0.0014, 14e6], [-0.0032, 28e6], [-0.006, 9e6]] as const) ridge(m.long_liq!, at(frac), span(0.0004), usd);
  for (const [frac, usd] of [[0.0012, 11e6], [0.0028, 17e6], [0.0052, 7e6]] as const) ridge(m.short_liq!, at(frac), span(0.0004), usd);
  for (const [frac, usd] of [[-0.0007, 4e6], [-0.0024, 3e6]] as const) ridge(m.long_stop!, at(frac), span(0.0002), usd);
  for (const [frac, usd] of [[0.0008, 3e6], [0.0021, 2.5e6]] as const) ridge(m.short_stop!, at(frac), span(0.0002), usd);
  for (const [frac, usd] of [[0.0018, 2e6], [0.0035, 3e6]] as const) ridge(m.long_tp!, at(frac), span(0.0003), usd);
  for (const [frac, usd] of [[-0.0016, 1.5e6], [-0.0036, 2.5e6]] as const) ridge(m.short_tp!, at(frac), span(0.0003), usd);
  ridge(m.long_entry!, priceBin - span(0.0006), span(0.002), 6e6);
  ridge(m.short_entry!, priceBin + span(0.0006), span(0.002), 5e6);
  // Longs only liquidate below the price and shorts above it.
  for (let i = 0; i < n; i++) {
    if (i >= priceBin) { m.long_liq![i] = 0; m.short_tp![i] = 0; m.long_stop![i] = 0; }
    if (i <= priceBin) { m.short_liq![i] = 0; m.long_tp![i] = 0; m.short_stop![i] = 0; }
  }
  return {
    bin, p0, n, range: 0.08,
    long_liq: m.long_liq!, short_liq: m.short_liq!, long_stop: m.long_stop!, short_stop: m.short_stop!,
    long_tp: m.long_tp!, short_tp: m.short_tp!, long_entry: m.long_entry!, short_entry: m.short_entry!,
    skew: { long_usd: 1_100_000_000, short_usd: 900_000_000, long_upnl_usd: -18_000_000, short_upnl_usd: 12_000_000,
      long_in_profit_usd: 682_000_000, short_in_profit_usd: 369_000_000, long_wallets: 812, short_wallets: 604 },
  };
}
