import type { BookMinute } from '../../data/sharedDepth';
import { MAX_STRIP_PIXELS } from './strip';
import { heatColor } from './heat';

export const MINUTE_MS = 60_000;
const MAX_MINUTE_COLS = 1441;

/**
 * The time range the 1-minute layer is drawn over: the visible part of the minute data that lies before the first
 * 1 s column (the 1 s heat wins wherever it exists). Null when nothing of it is on screen.
 */
export function minuteDrawSpan(view: { t0: number; t1: number }, oldest: number | null, newest: number | null, firstSecond: number | null) {
  if (oldest === null || newest === null) return null;
  const t0 = Math.max(view.t0, oldest);
  const t1 = Math.min(view.t1, newest + MINUTE_MS, firstSecond ?? Infinity);
  return t1 > t0 ? { t0, t1 } : null;
}

/** Where book history starts: the oldest minute when there is minute data, else the oldest 1 s column. */
export function historyStartTime(firstSecond: number | null, oldestMinute: number | null): number | null {
  if (firstSecond === null) return oldestMinute;
  return oldestMinute === null ? firstSecond : Math.min(firstSecond, oldestMinute);
}

/** Price rows of the minute strip: one row per bin over the union of the minutes, clamped to the pixel budget around the newest. */
export function minuteStripSpan(minutes: readonly BookMinute[], bin: number) {
  if (minutes.length === 0) return null;
  let lo = Infinity, hi = -Infinity;
  for (const m of minutes) {
    lo = Math.min(lo, m.p0);
    hi = Math.max(hi, m.p0 + m.bids.length * bin);
  }
  const maxRows = Math.max(1, Math.floor(MAX_STRIP_PIXELS / MAX_MINUTE_COLS));
  let rows = Math.round((hi - lo) / bin);
  if (rows > maxRows) {
    const last = minutes[minutes.length - 1]!;
    const mid = last.p0 + last.bids.length * bin / 2;
    const minLo = lo;
    hi = Math.min(hi, Math.round((mid + maxRows * bin / 2) / bin) * bin);
    lo = Math.max(minLo, hi - maxRows * bin);
    hi = lo + maxRows * bin;
    rows = maxRows;
  }
  return { top: hi, rows: Math.max(1, rows) };
}

/** Fill one pixel column (RGBA, `rows` tall, row 0 at price `top`) with the same colours the 1 s heat uses. */
export function paintMinuteColumn(d: Uint8ClampedArray, m: BookMinute, top: number, rows: number, win: { lo: number; hi: number }) {
  const wl = win.lo * 0.5;
  for (let i = 0; i < m.bids.length; i++) {
    const bid = m.bids[i]!, ask = m.asks[i]!;
    const usd = bid + ask;
    if (!(usd > 0)) continue;
    const row = Math.round((top - (m.p0 + (i + 1) * m.bin)) / m.bin);
    if (row < 0 || row >= rows) continue;
    const c = heatColor(Math.max(usd, wl), win.lo, win.hi, bid >= ask ? 'bid' : 'ask');
    const o = row * 4;
    d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2];
    d[o + 3] = usd >= win.lo ? 255 : Math.round(255 * Math.max(0, Math.min(1, (usd - wl) / (win.lo - wl))));
  }
}
