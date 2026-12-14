const MINUS = '−';

export function fmtUsd(v: number): string {
  const a = Math.abs(v);
  const s = v < 0 ? MINUS : '';
  // Pick the tier after rounding, so 999_500 reads "$1.0M" and not "$1000K".
  if (a >= 1e9 || Math.round(a / 1e5) / 10 >= 1000) return `${s}$${(a / 1e9).toFixed(1)}B`;
  if (a >= 1e6 || Math.round(a / 1e3) >= 1000) return `${s}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${s}$${Math.round(a / 1e3)}K`;
  return `${s}$${Math.round(a)}`;
}

export function fmtBps(v: number): string {
  const r = Math.round(v * 10) / 10;
  return `${r < 0 ? MINUS : '+'}${Math.abs(r).toFixed(1)} bps`;
}

/** Difference of two rates (0.40) as percentage points. */
export function fmtPts(d: number): string {
  const r = Math.round(d * 100);
  return `${r < 0 ? MINUS : '+'}${Math.abs(r)} pts`;
}

/** UTC milliseconds shown as IST (UTC+05:30, no DST). */
export function fmtIst(ms: number): string {
  const d = new Date(ms + 330 * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} IST`;
}

/** UTC milliseconds as an IST calendar day, e.g. "6 Dec 2026". */
export function fmtDay(ms: number): string {
  const d = new Date(ms + 330 * 60_000);
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]!;
  return `${d.getUTCDate()} ${m} ${d.getUTCFullYear()}`;
}

export const oiFormat = (v: number) => (Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(3)}B` : fmtUsd(v));
