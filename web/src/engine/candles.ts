import type { Candle, Coin, VenueId } from '../types';

const MINUTE = 60_000;
const LIMIT = 1500;
/** The short builder's bucket and how much it keeps (15 minutes of 5-second candles). */
export const SHORT_CANDLE_MS = 5_000;
export const SHORT_CANDLE_LIMIT = 180;

/**
 * The drawn candle size for a window: 5 s up to a 1-minute window, 15 s up to 5 minutes, else 1 minute.
 * The 1 s of slack absorbs a window that is a hair over its button (zoom rounding).
 */
export function candleMsFor(windowMs: number): number {
  if (windowMs <= MINUTE) return 5_000;
  if (windowMs <= 5 * MINUTE) return 15_000;
  return MINUTE;
}

/** The header's candle-size text: "5s", "15s" or "1m". */
export const candleSizeLabel = (ms: number) => ms >= MINUTE ? `${ms / MINUTE}m` : `${ms / 1000}s`;

/** Merge ascending candles into `ms` buckets: open = first open, close = last close, high/low extremes, volume sum. */
export function mergeCandles(bars: readonly Candle[], ms: number): Candle[] {
  const out: Candle[] = [];
  for (const bar of bars) {
    const t = Math.floor(bar.t / ms) * ms;
    const last = out.at(-1);
    if (last?.t === t) {
      last.h = Math.max(last.h, bar.h);
      last.l = Math.min(last.l, bar.l);
      last.c = bar.c;
      last.v += bar.v;
    } else out.push({ ...bar, t });
  }
  return out;
}

/** A late trade is accepted by the gate up to 10 s old plus 2 s of skew; older than that, a bar can no longer change. */
const CORRECTABLE_MS = 12_000;

/** Exchange times of the first and last tick folded into a tick-built bar. Seeded (REST) bars have none and stay untouched. */
interface Span { bar: Candle; first: number; last: number }

export class CandleBuilder {
  private series: Candle[] = [];
  private spans = new Map<number, Span>();
  private lastPriceTime = 0;

  constructor(private readonly bucket = MINUTE, private readonly limit = LIMIT) {}

  seed(rest: Candle[], now = Date.now()) {
    const initial = new Map(rest.map(c => [c.t, c]));
    for (const c of this.series) {
      // The exchange has the full OHLC for closed minutes, including trades before the tab connected.
      if (!initial.has(c.t) || c.t + this.bucket > now) initial.set(c.t, c);
    }
    this.series = [...initial.values()].sort((a, b) => a.t - b.t).slice(-this.limit);
  }

  onTick(t: number, px: number, usd: number) {
    const minute = Math.floor(t / this.bucket) * this.bucket;
    const last = this.series.at(-1);
    if (!last || minute > last.t) {
      const bar = { t: minute, o: px, h: px, l: px, c: px, v: usd };
      this.series.push(bar);
      this.spans.set(minute, { bar, first: t, last: t });
      if (this.series.length > this.limit) this.series.shift();
      this.lastPriceTime = Math.max(this.lastPriceTime, t);
      this.prune();
      return;
    }
    if (minute === last.t) {
      last.h = Math.max(last.h, px);
      last.l = Math.min(last.l, px);
      last.v += usd;
      const span = this.spans.get(minute);
      if (span?.bar === last) {
        if (t < span.first) { span.first = t; last.o = px; }
        if (t >= span.last) { span.last = t; last.c = px; }
      } else if (t >= this.lastPriceTime) last.c = px; // a seeded bar: no tick times, close follows the newest tick
      this.lastPriceTime = Math.max(this.lastPriceTime, t);
      return;
    }
    this.late(minute, t, px, usd);
  }

  /** A trade for an earlier bucket than the newest: fold it into its own bar while the gate could still accept one. */
  private late(minute: number, t: number, px: number, usd: number) {
    if (t < this.lastPriceTime - CORRECTABLE_MS) return;
    const series = this.series;
    let i = series.length - 1;
    while (i >= 0 && series[i]!.t > minute) i--;
    const bar = series[i];
    if (bar?.t === minute) {
      const span = this.spans.get(minute);
      if (span?.bar !== bar) return; // exchange-reconciled history wins
      bar.h = Math.max(bar.h, px);
      bar.l = Math.min(bar.l, px);
      bar.v += usd;
      if (t < span.first) { span.first = t; bar.o = px; }
      if (t >= span.last) { span.last = t; bar.c = px; }
      return;
    }
    if (i < 0 && series.length >= this.limit) return;
    const fresh = { t: minute, o: px, h: px, l: px, c: px, v: usd };
    series.splice(i + 1, 0, fresh);
    this.spans.set(minute, { bar: fresh, first: t, last: t });
    if (series.length > this.limit) series.shift();
  }

  private prune() {
    const cut = this.lastPriceTime - CORRECTABLE_MS - this.bucket;
    for (const k of this.spans.keys()) if (k < cut) this.spans.delete(k);
  }

  candles(tf: 1 | 5 | 15 | 60 = 1) {
    if (tf === 1 && this.bucket === MINUTE) return this.series;
    return mergeCandles(this.series, MINUTE * tf);
  }

  /** The raw series at the builder's own bucket size. */
  raw() { return this.series; }
}

type Interval = '1m' | '1h';

const finite = (rows: Candle[]) =>
  rows.filter(c => [c.t, c.o, c.h, c.l, c.c, c.v].every(Number.isFinite) && c.o > 0 && c.l > 0).sort((a, b) => a.t - b.t);

async function getJson(url: string, fetchFn: typeof fetch): Promise<any> {
  const response = await fetchFn(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Candle history HTTP ${response.status}`);
  return response.json();
}

/** Binance klines. `v` is quote volume (USD), kline index 7. */
export async function fetchKlines(coin: Coin, interval: Interval, limit: number, futures = true, fetchFn: typeof fetch = fetch) {
  const endpoint = futures ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
  const rows: unknown = await getJson(`${endpoint}?symbol=${coin}USDT&interval=${interval}&limit=${limit}`, fetchFn);
  if (!Array.isArray(rows)) throw new Error('Invalid candle payload');
  return finite(rows.filter(r => Array.isArray(r) && r.length >= 8).map((r): Candle => ({
    t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[7]),
  })));
}

/** OKX history, newest first, 100 rows a page, paged back with `after`. `v` is volCcyQuote (index 7). */
async function okxKlines(coin: Coin, interval: Interval, limit: number, fetchFn: typeof fetch, onLatest?: (bars: Candle[]) => void) {
  const bar = interval === '1h' ? '1H' : '1m';
  const out: Candle[] = [];
  let after: string | null = null;
  while (out.length < limit) {
    const url: string = `https://www.okx.com/api/v5/market/history-candles?instId=${coin}-USDT-SWAP&bar=${bar}&limit=100`
      + (after ? `&after=${after}` : '');
    const body = await getJson(url, fetchFn);
    if (!Array.isArray(body?.data)) throw new Error('Invalid candle payload');
    const page = body.data.filter((r: unknown) => Array.isArray(r) && r.length >= 8);
    if (!page.length) break;
    for (const r of page) out.push({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[7]) });
    if (after === null && page.length === 100 && out.length < limit) onLatest?.(finite(out));
    after = String(page[page.length - 1][0]);
    if (page.length < 100) break;
  }
  return finite(out).slice(-limit);
}

/** Bybit linear klines, newest first, up to 1000 a page, paged back with `end`. `v` is turnover (index 6). */
async function bybitKlines(coin: Coin, interval: Interval, limit: number, fetchFn: typeof fetch) {
  const out: Candle[] = [];
  let end: number | null = null;
  while (out.length < limit) {
    const want = Math.min(1000, limit - out.length);
    const url: string = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${coin}USDT&interval=${interval === '1h' ? '60' : '1'}`
      + `&limit=${want}` + (end === null ? '' : `&end=${end}`);
    const body = await getJson(url, fetchFn);
    const list = body?.result?.list;
    if (body?.retCode !== 0 || !Array.isArray(list)) throw new Error('Invalid candle payload');
    const page = list.filter((r: unknown) => Array.isArray(r) && r.length >= 7);
    if (!page.length) break;
    for (const r of page) out.push({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[6]) });
    end = Number(page[page.length - 1][0]) - 1;
    if (page.length < want) break;
  }
  return finite(out).slice(-limit);
}

/**
 * Bitget USDT-FUTURES candles, ascending, up to 1000 a page, paged back with `endTime` (inclusive).
 * Index 6 is quote volume (USDT). The granularities are 1m and 1H (upper case H).
 */
async function bitgetKlines(coin: Coin, interval: Interval, limit: number, fetchFn: typeof fetch) {
  const out: Candle[] = [];
  let end: number | null = null;
  while (out.length < limit) {
    const want = Math.min(1000, limit - out.length);
    const url: string = `https://api.bitget.com/api/v2/mix/market/candles?symbol=${coin}USDT&productType=USDT-FUTURES`
      + `&granularity=${interval === '1h' ? '1H' : '1m'}&limit=${want}` + (end === null ? '' : `&endTime=${end}`);
    const body = await getJson(url, fetchFn);
    if (body?.code !== '00000' || !Array.isArray(body.data)) throw new Error('Invalid candle payload');
    const page = body.data.filter((r: unknown) => Array.isArray(r) && r.length >= 7);
    if (!page.length) break;
    for (const r of page) out.push({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[6]) });
    end = Math.min(...page.map((r: string[]) => Number(r[0]))) - 1;
    if (page.length < want) break;
  }
  return finite(out).slice(-limit);
}

/** Candle history from a reference venue's REST, ascending, with `v` as quote volume (USD). */
export function fetchVenueKlines(venue: VenueId, coin: Coin, interval: Interval, limit: number,
  fetchFn: typeof fetch = fetch, onLatest?: (bars: Candle[]) => void) {
  switch (venue) {
    case 'binance_perp': return fetchKlines(coin, interval, limit, true, fetchFn);
    case 'okx_perp': return okxKlines(coin, interval, limit, fetchFn, onLatest);
    case 'bybit_perp': return bybitKlines(coin, interval, limit, fetchFn);
    case 'bitget_perp': return bitgetKlines(coin, interval, limit, fetchFn);
    default: return Promise.reject(new Error(`Kline fetcher not wired for ${venue}`));
  }
}
