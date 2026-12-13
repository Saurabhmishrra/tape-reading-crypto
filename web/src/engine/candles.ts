import type { Candle, Coin, VenueId } from '../types';

const MINUTE = 60_000;
const LIMIT = 1500;
/** The short builder's bucket and how much it keeps (15 minutes of 5-second candles). */
export const SHORT_CANDLE_MS = 5_000;
export const SHORT_CANDLE_LIMIT = 180;

const HOUR = 60 * MINUTE;

/**
 * The drawn candle size for a window, so a range shows a readable number of candles and the SMA 20 matches the
 * same timeframe elsewhere: 5 s up to a 1-minute window, 15 s up to 5 minutes, 1 minute up to 2 hours (15m, 30m
 * and 1h ranges), 5 minutes up to 8 hours (the 4h range), 15 minutes up to a day, else 1 hour. Sizes of a minute and
 * more are merged from the 1-minute series on exchange (UTC epoch) boundaries.
 */
export function candleMsFor(windowMs: number): number {
  if (windowMs <= MINUTE) return 5_000;
  if (windowMs <= 5 * MINUTE) return 15_000;
  if (windowMs <= 2 * HOUR) return MINUTE;
  if (windowMs <= 8 * HOUR) return 5 * MINUTE;
  if (windowMs <= 24 * HOUR) return 15 * MINUTE;
  return HOUR;
}

/** The header's candle-size text: "5s", "15s", "1m", "5m", "15m" or "1h". */
export const candleSizeLabel = (ms: number) =>
  ms >= HOUR ? `${ms / HOUR}h` : ms >= MINUTE ? `${ms / MINUTE}m` : `${ms / 1000}s`;

/**
 * The 1-minute series merged into `ms` candles. A leading bucket that the series only covers in part is dropped, so
 * the oldest candle is not drawn with a wrong open, high or low.
 */
export function longerCandles(minute: readonly Candle[], ms: number): Candle[] {
  const first = minute[0];
  if (!first || ms <= MINUTE) return [...minute];
  const start = Math.ceil(first.t / ms) * ms;
  // Omit the entire bucket if a minute is missing. Only a contiguous live tail may be partial.
  const valid: Candle[] = [];
  for (let i = 0; i < minute.length;) {
    const t = Math.floor(minute[i]!.t / ms) * ms;
    if (!Number.isFinite(t) || t + ms <= t) { i++; continue; }
    const from = i;
    let continuous = t >= start;
    while (i < minute.length && minute[i]!.t < t + ms) {
      if (minute[i]!.t !== t + (i - from) * MINUTE) continuous = false;
      i++;
    }
    if (continuous && (i === minute.length || i - from === ms / MINUTE)) valid.push(...minute.slice(from, i));
  }
  return mergeCandles(valid, ms);
}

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
  private dirtyFrom = -Infinity;
  private previousFirst = Infinity;

  constructor(private readonly bucket = MINUTE, private readonly limit = LIMIT) {}

  seed(rest: Candle[], now = Date.now()) {
    this.dirtyFrom = -Infinity;
    const initial = new Map(rest.map(c => [c.t, c]));
    for (const c of this.series) {
      // The exchange has the full OHLC for closed minutes, including trades before the tab connected.
      if (!initial.has(c.t) || c.t + this.bucket > now) initial.set(c.t, c);
    }
    this.series = [...initial.values()].sort((a, b) => a.t - b.t).slice(-this.limit);
  }

  onTick(t: number, px: number, usd: number) {
    const minute = Math.floor(t / this.bucket) * this.bucket;
    this.dirtyFrom = Math.min(this.dirtyFrom, minute);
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

  /** Single ordered worker channel. A seed dirties all history, a late trade dirties its whole suffix. */
  takeUpdate(limit: number, cutoff: number, full: boolean) {
    let start = Math.max(0, this.series.length - limit);
    while (start < this.series.length && this.series[start]!.t < cutoff) start++;
    let index = start;
    const first = this.series[start]?.t ?? Infinity;
    if (!full && first >= this.previousFirst) {
      index = this.series.length;
      while (index > start && this.series[index - 1]!.t >= this.dirtyFrom) index--;
    }
    this.dirtyFrom = Infinity;
    this.previousFirst = first;
    return { first, bars: this.series.slice(index) };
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
export async function fetchKlines(coin: Coin, interval: Interval, limit: number, futures = true, fetchFn: typeof fetch = fetch, onLatest?: (bars: Candle[]) => void): Promise<Candle[]> {
  // Keep the first response small and within both the spot and perp page limits.
  if (interval === '1m' && limit > 300) {
    const latest = await fetchKlines(coin, interval, 300, futures, fetchFn);
    if (latest.length < 300) return latest;
    onLatest?.(latest);
    const earlier: Candle[] = [];
    const endpoint = futures ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
    let until = latest[0]!.t;
    while (latest.length + earlier.length < limit) {
      const size = Math.min(1000, limit - latest.length - earlier.length);
      try {
        const page = await getJson(`${endpoint}?symbol=${coin}USDT&interval=1m&limit=${size}&endTime=${until - 1}`, fetchFn);
        const bars = binanceRows(page).filter(b => b.t < until);
        if (!bars.length) break;
        earlier.unshift(...bars);
        until = bars[0]!.t;
        if (bars.length < size) break;
      } catch { break; }
    }
    return [...earlier, ...latest].slice(-limit);
  }
  const endpoint = futures ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
  const rows: unknown = await getJson(`${endpoint}?symbol=${coin}USDT&interval=${interval}&limit=${limit}`, fetchFn);
  return binanceRows(rows);
}

function binanceRows(rows: unknown): Candle[] {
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
    case 'binance_perp': return fetchKlines(coin, interval, limit, true, fetchFn, onLatest);
    case 'okx_perp': return okxKlines(coin, interval, limit, fetchFn, onLatest);
    case 'bybit_perp': return bybitKlines(coin, interval, limit, fetchFn);
    case 'bitget_perp': return bitgetKlines(coin, interval, limit, fetchFn);
    default: return Promise.reject(new Error(`Kline fetcher not wired for ${venue}`));
  }
}

/** Apply a worker suffix to the page-owned buffer. setCandles invalidates all derived renderer caches. */
export function mergeUpdate(previous: Candle[], first: number | undefined, bars: Candle[]): Candle[] {
  if (first === undefined || first === Infinity || bars[0]?.t === first) return bars;
  let start = 0, end = previous.length;
  while (start < end && previous[start]!.t < first) start++;
  const from = bars[0]?.t ?? Infinity;
  while (end > start && previous[end - 1]!.t >= from) end--;
  previous.length = end;
  if (start) previous.splice(0, start);
  for (const bar of bars) previous.push(bar);
  return previous;
}
