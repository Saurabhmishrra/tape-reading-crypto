/** Largest offscreen strip we allow, in pixels (Safari caps canvas area near 16.7 MP). */
export const MAX_STRIP_PIXELS = 16_000_000;
const MIN_COLS = 1024;
const MAX_COLS = 4096;

/** Strip size for a grid of `bins` price rows: 3x headroom vertically, as many columns as the area cap allows. */
export function stripGeometry(bins: number): { rows: number; cols: number } {
  let rows = Math.max(1, bins) * 3;
  let cols = Math.min(MAX_COLS, Math.floor(MAX_STRIP_PIXELS / rows));
  if (cols < MIN_COLS) { // very tall grid: give up headroom before giving up history
    rows = Math.min(rows, Math.max(bins, Math.floor(MAX_STRIP_PIXELS / MIN_COLS)));
    cols = Math.max(1, Math.min(MAX_COLS, Math.floor(MAX_STRIP_PIXELS / rows)));
  }
  return { rows, cols };
}

/** Drop items older than `t` (events outlive the strip horizon for nothing). Returns a new array only if needed. */
export function pruneBefore<T extends { t: number }>(items: T[], t: number): T[] {
  if (items.length === 0 || items[0]!.t >= t) {
    return items.some((x) => x.t < t) ? items.filter((x) => x.t >= t) : items;
  }
  return items.filter((x) => x.t >= t);
}
