import type { Candle, GridColumn, Level, LevelType, Liq, ScoreRow, Scorecard, Trade } from '../types';

/** Deterministic fake BTC market for the demo: depth grid, candles, big prints, liquidations, levels. */
export const COL_MS = 5_000;
export const SYNTH_START_MS = Date.UTC(2026, 11, 6, 5, 0, 0);
export const SYNTH_TOTAL_COLS = 1_680;
/** Columns before this index are "history"; the demo streams the rest to show live scrolling. */
export const SYNTH_LIVE_START = 1_440;
const BIN = 5;
const NBINS = 480;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Wall { price: number; usd: number; born: number; dies: number; width: number; pull: boolean; goneAt: number }

export function synthetic(seed: number) {
  const r = rng(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const secs = (SYNTH_TOTAL_COLS * COL_MS) / 1000;

  // Price path, one step a second: drift regimes plus bursts of volatility.
  const px: number[] = [];
  let p = 97_240 + (r() - 0.5) * 400;
  let drift = 0;
  let vol = 0.9;
  for (let s = 0; s <= secs; s++) {
    if (s % 240 === 0) drift = (r() - 0.5) * 0.35;
    if (s % 90 === 0) vol = 0.5 + r() * 1.6;
    p += drift + gauss() * vol;
    px.push(p);
  }

  // Candles (1 m).
  const candles: Candle[] = [];
  for (let m = 0; m < secs / 60; m++) {
    const seg = px.slice(m * 60, m * 60 + 61);
    candles.push({
      t: SYNTH_START_MS + m * 60_000, o: seg[0]!, h: Math.max(...seg), l: Math.min(...seg), c: seg[seg.length - 1]!,
      v: 80 + r() * 260,
    });
  }

  // Resting walls: gaussian ridges that live for minutes; some are pulled as price approaches, some get eaten.
  const walls: Wall[] = [];
  for (let i = 0; i < 16; i++) {
    const born = Math.floor(r() * SYNTH_TOTAL_COLS * 0.8);
    const centre = px[Math.min(px.length - 1, born * (COL_MS / 1000))]!;
    const off = (40 + r() * 480) * (r() < 0.5 ? -1 : 1);
    walls.push({
      price: centre + off, usd: Math.exp(Math.log(2.5e6) + r() * Math.log(5)), born, dies: born + 70 + Math.floor(r() * 360),
      width: 2 + r() * 3, pull: r() < 0.4, goneAt: -1,
    });
  }
  // smooth noise in absolute price and slowly in time: calm bands, no grain
  const ph = [r() * 6.28, r() * 6.28, r() * 6.28, r() * 6.28];
  const field = (price: number, i: number) =>
    1 + 0.22 * Math.sin(price * 0.021 + ph[0]! + i * 0.0011) + 0.15 * Math.sin(price * 0.047 + ph[1]! - i * 0.0019)
      + 0.1 * Math.sin(price * 0.009 + ph[2]! + i * 0.0006);

  const columns: GridColumn[] = [];
  for (let i = 0; i < SYNTH_TOTAL_COLS; i++) {
    const mid = px[i * (COL_MS / 1000)]!;
    const p0 = Math.round((mid - (NBINS / 2) * BIN) / BIN) * BIN;
    const bids = new Float32Array(NBINS);
    const asks = new Float32Array(NBINS);
    const mi = Math.floor((mid - p0) / BIN);
    for (let b = 0; b < NBINS; b++) {
      const dist = Math.abs(b - mi) * BIN;
      if (dist < 10) continue; // the spread
      // depth rises smoothly away from mid and flattens out
      const base = 5e5 * (1 - Math.exp(-dist / 140)) * field(p0 + b * BIN, i) * (0.97 + r() * 0.06);
      (b < mi ? bids : asks)[b] = base;
    }
    for (const w of walls) {
      if (i < w.born || i > w.dies) continue;
      const dist = Math.abs(w.price - mid);
      if (w.goneAt < 0 && ((w.pull && dist < 40) || (w.price < mid) !== (w.price < px[Math.max(0, (i - 1) * (COL_MS / 1000))]!) )) w.goneAt = i;
      let env = Math.min(1, (i - w.born) / 10);
      if (w.goneAt >= 0) env *= Math.max(0, 1 - (i - w.goneAt) / 4);
      if (env <= 0) continue;
      const sd = w.width * BIN;
      for (let b = 0; b < NBINS; b++) {
        const d = (p0 + b * BIN + BIN / 2 - w.price) / sd;
        if (Math.abs(d) > 3) continue;
        const arr = b < mi ? bids : asks;
        arr[b] = arr[b]! + w.usd * env * Math.exp(-0.5 * d * d);
      }
    }
    columns.push({ t: SYNTH_START_MS + i * COL_MS, p0, bin: BIN, bids, asks });
  }

  // Big prints and liquidations.
  const prints: Trade[] = [];
  const liqs: Liq[] = [];
  for (let s = 5; s < secs; s++) {
    const mv = px[s]! - px[s - 5]!;
    if (r() < 0.02) {
      prints.push({
        venue: r() < 0.6 ? 'binance_perp' : 'bybit_perp', coin: 'BTC', t: SYNTH_START_MS + s * 1000, px: px[s]!,
        usd: Math.exp(Math.log(2.5e5) + r() * Math.log(40)), side: r() < 0.5 + Math.max(-0.35, Math.min(0.35, mv / 40)) ? 'buy' : 'sell',
      });
    }
    if (r() < 0.004 + Math.min(0.012, Math.abs(mv) / 1500)) {
      liqs.push({
        venue: 'binance_perp', coin: 'BTC', t: SYNTH_START_MS + s * 1000, px: px[s]!,
        usd: Math.exp(Math.log(1.2e5) + r() * Math.log(25)), side: mv < 0 ? 'long' : 'short',
      });
    }
  }

  // Levels, anchored to the price when the demo goes live: one or more of every type.
  const now = px[SYNTH_LIVE_START * (COL_MS / 1000)]!;
  const round500 = Math.round(now / 500) * 500;
  const spec: Array<[LevelType, Level['scope'], number, number, number | null, string | null]> = [
    ['forced_flow', 'everyone', +285, 14, 6.4e6, null],
    ['liq_cluster', null, -410, 9, 3.1e6, null],
    ['stop_cluster', 'everyone', -175, 11, 2.2e6, null],
    ['tp_cluster', 'pnl', +145, 8, 1.4e6, null],
    ['wall', null, -92, 4, 5.8e6, null],
    ['stop_pool', null, +370, 6, null, null],
    ['pivot', null, +60, 0, null, 'R1'],
    ['round', null, round500 - now, 0, null, null],
  ];
  const levels: Level[] = spec.map(([type, scope, off, half, usd, name], i) => {
    const price = Math.round((now + off) * 10) / 10;
    return {
      id: `synthetic-${i}`, coin: 'BTC', type, scope, side: price < now ? 'support' : 'resistance', price,
      lo: price - half, hi: price + half, far: null, usd, name, source: 'hyperliquid',
    };
  });

  return { columns, candles, prints, liqs, levels };
}

const demoRow = (o: Partial<ScoreRow>): ScoreRow => ({
  coin: 'BTC', type: 'tp_cluster', scope: 'pnl', side: '*', bucket: '*', n: 50, blocks: 9,
  held_real: 0.9, held_placebo: 0.78, d_held: 0.12, ci: [0.05, 0.19], holdout_mean: 0.1,
  verdict: 'beats', confirmed: true, swept_real: null, swept_placebo: null,
  rev15_median_bps: null, rev60_median_bps: null, pulled_share: null, ...o,
});

/** A demo live scorecard so the "holds" and "collecting" styles appear next to the reference grades. */
export function demoLiveScorecard(): Scorecard {
  return {
    version: 1, source: 'grader', generated_ms: SYNTH_START_MS,
    window: { from_ms: SYNTH_START_MS - 86_400_000, to_ms: SYNTH_START_MS, days: 1 },
    rows: [
      demoRow({ type: 'tp_cluster', scope: 'pnl', n: 50, verdict: 'beats', d_held: 0.12 }),
      demoRow({ type: 'round', scope: null, n: 7, verdict: 'too_few', d_held: 0.02, confirmed: false }),
    ],
  };
}
