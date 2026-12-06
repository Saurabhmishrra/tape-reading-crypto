import type { Candle, Coin } from '../types';

const MINUTE = 60_000;
const LIMIT = 1500;

export class CandleBuilder {
  private series: Candle[] = [];
  private lastPriceTime = 0;

  seed(rest: Candle[]) {
    const initial = new Map(rest.map(c => [c.t, c]));
    for (const c of this.series) initial.set(c.t, c);
    this.series = [...initial.values()].sort((a, b) => a.t - b.t).slice(-LIMIT);
  }

  onTick(t: number, px: number, usd: number) {
    const minute = Math.floor(t / MINUTE) * MINUTE;
    const last = this.series.at(-1);
    if (last && minute < last.t) return;
    const quantity = usd / px;
    if (last?.t === minute) {
      last.h = Math.max(last.h, px);
      last.l = Math.min(last.l, px);
      if (t >= this.lastPriceTime) last.c = px;
      last.v += quantity;
    } else {
      this.series.push({ t: minute, o: px, h: px, l: px, c: px, v: quantity });
      if (this.series.length > LIMIT) this.series.shift();
    }
    this.lastPriceTime = Math.max(this.lastPriceTime, t);
  }

  candles(tf: 1 | 5 | 15 | 60 = 1) {
    if (tf === 1) return this.series;
    const result: Candle[] = [];
    for (const bar of this.series) {
      const t = Math.floor(bar.t / (MINUTE * tf)) * MINUTE * tf;
      const last = result.at(-1);
      if (last?.t === t) {
        last.h = Math.max(last.h, bar.h);
        last.l = Math.min(last.l, bar.l);
        last.c = bar.c;
        last.v += bar.v;
      } else result.push({ ...bar, t });
    }
    return result;
  }
}

export async function fetchKlines(coin: Coin, interval: '1m' | '1h', limit: number, futures = true) {
  const endpoint = futures ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
  const response = await fetch(`${endpoint}?symbol=${coin}USDT&interval=${interval}&limit=${limit}`,
    { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Candle history HTTP ${response.status}`);
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error('Invalid candle payload');
  return rows.filter(r => Array.isArray(r) && r.length >= 6).map((r): Candle => ({
    t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]),
  })).filter(c => [c.t, c.o, c.h, c.l, c.c, c.v].every(Number.isFinite) && c.o > 0 && c.l > 0);
}
