import type { View } from './renderer';

/** A press that travels less than this many CSS px in total is a click, not a drag. */
export const CLICK_PX = 5;
/** The newest data sits this share of the visible span away from the right edge. */
export const LIVE_MARGIN = 0.1;
/** The data the chart can show, in ms. `newest` is the end of the newest heat column (or candle, before any column). */
export interface DataSpan { oldest: number; newest: number }

/**
 * Clamp a time window inside [oldest, newest + LIVE_MARGIN x span]. The span is capped at maxSpan and at the data
 * length plus margin, and floored at minSpan. Price (p0/p1) is untouched.
 */
export function clampTime(v: View, span: DataSpan, minSpan: number, maxSpan: number): View {
  const data = Math.max(0, span.newest - span.oldest);
  // data + margin: w <= data + LIVE_MARGIN x w
  const width = Math.max(minSpan, Math.min(v.t1 - v.t0, maxSpan, data / (1 - LIVE_MARGIN)));
  let t1 = Math.min(v.t1, span.newest + LIVE_MARGIN * width);
  let t0 = t1 - width;
  if (t0 < span.oldest) { t0 = span.oldest; t1 = t0 + width; }
  return { ...v, t0, t1 };
}

/** The live window for a span: the right edge sits LIVE_MARGIN x span past the newest data. */
export function liveWindow(newest: number, span: number): { t0: number; t1: number } {
  const t1 = newest + LIVE_MARGIN * span;
  return { t0: t1 - span, t1 };
}
