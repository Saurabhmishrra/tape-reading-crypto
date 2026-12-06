const MINUS = '−';
const trim = (n: number, d = 1) => n.toFixed(d).replace(/\.0+$/, '');

export function fmtUsd(v: number): string {
  const a = Math.abs(v);
  const s = v < 0 ? MINUS : '';
  if (a >= 1e9) return `${s}$${trim(a / 1e9)}B`;
  if (a >= 1e6) return `${s}$${trim(a / 1e6)}M`;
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
