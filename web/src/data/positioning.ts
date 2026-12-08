// Open interest and long/short account shares from public Binance and Bybit endpoints (all send CORS headers).
// Nothing here throws: a venue that cannot be read becomes 'unreachable', one that does not list the coin 'unlisted'.

export interface OiPoint { t: number; usd: number }
export interface ShareLong { t: number; long: number } // 0..1
export type Series<T> = T[] | 'unreachable' | 'unlisted';
export interface PositioningData {
  oi: { binance: Series<OiPoint>; bybit: Series<OiPoint> };
  ls: { binanceAccounts: Series<ShareLong>; binanceTop: Series<ShareLong>; bybitAccounts: Series<ShareLong> };
}

export const STEP_MS = 300_000;
export const HISTORY_POINTS = 96; // 8 h of 5 minutes; under Bybit's 200 cap, so no paging
const HISTORY_WINDOW_MS = 8 * 3600_000;
const REFRESH_LIMIT = 3;
const REFRESH_MS = 60_000;
const TIMEOUT_MS = 8_000;

type Row = Record<string, unknown>;
const rows = (json: unknown): Row[] => (Array.isArray(json) ? (json as Row[]) : []);
const bybitRows = (json: unknown): Row[] => {
  const list = ((json as { result?: { list?: unknown } } | null)?.result?.list);
  return Array.isArray(list) ? (list as Row[]) : [];
};
const asc = <T extends { t: number }>(a: T[]) => a.sort((x, y) => x.t - y.t);
function keep<T extends { t: number }>(items: Array<T | null>): T[] {
  return asc(items.filter((p): p is T => p !== null));
}
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

export function parseBinanceOiHist(json: unknown): OiPoint[] {
  return keep(rows(json).map(r => {
    const t = num(r.timestamp), usd = num(r.sumOpenInterestValue);
    return t === null || usd === null ? null : { t, usd };
  }));
}

/** Binance's implied price per timestamp: value / coins. */
function binancePrices(json: unknown): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of rows(json)) {
    const t = num(r.timestamp), v = num(r.sumOpenInterestValue), c = num(r.sumOpenInterest);
    if (t !== null && v !== null && c !== null && c > 0) out.set(t, v / c);
  }
  return out;
}

export function parseBybitOi(json: unknown, priceAt: (t: number) => number | null): OiPoint[] {
  return keep(bybitRows(json).map(r => {
    const t = num(r.timestamp);
    // `openInterest` counts both sides of every position; Binance counts one. singleOpenInterest (since June 2026) is one side.
    const coins = num(r.singleOpenInterest) ?? (num(r.openInterest) !== null ? num(r.openInterest)! / 2 : null);
    const price = t === null ? null : priceAt(t);
    return t === null || coins === null || price === null ? null : { t, usd: coins * price };
  }));
}

export function parseBinanceLs(json: unknown): ShareLong[] {
  return keep(rows(json).map(r => {
    const t = num(r.timestamp), long = num(r.longAccount);
    return t === null || long === null ? null : { t, long };
  }));
}

export function parseBybitLs(json: unknown): ShareLong[] {
  return keep(bybitRows(json).map(r => {
    const t = num(r.timestamp), long = num(r.buyRatio);
    return t === null || long === null ? null : { t, long };
  }));
}

interface Reply { status: number; body: unknown }
async function getJson(url: string, fetchFn: typeof fetch): Promise<Reply | null> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_res, rej) => { timer = setTimeout(() => { ctl.abort(); rej(new Error('timeout')); }, TIMEOUT_MS); });
    const work = (async () => {
      const res = await fetchFn(url, { signal: ctl.signal });
      if (!res.ok) return { status: res.status, body: null };
      return { status: res.status, body: await res.json() as unknown };
    })();
    work.catch(() => {}); // a late rejection after the timeout is not an unhandled one
    return await Promise.race([work, timeout]);
  } catch { return null; } finally { clearTimeout(timer); }
}

/** Binance: an unknown symbol is HTTP 200 with `[]` (or 400). */
function binanceSeries<T>(r: Reply | null, parse: (j: unknown) => T[]): Series<T> {
  if (!r) return 'unreachable';
  if (r.status === 400) return 'unlisted';
  if (r.status < 200 || r.status >= 300 || !Array.isArray(r.body)) return 'unreachable';
  return r.body.length === 0 ? 'unlisted' : parse(r.body);
}

/** Bybit: retCode 10001 is an invalid symbol; any other non-zero retCode or HTTP failure is unreachable. */
function bybitSeries<T>(r: Reply | null, parse: (j: unknown) => T[]): Series<T> {
  if (!r || r.status < 200 || r.status >= 300) return 'unreachable';
  const code = (r.body as { retCode?: unknown } | null)?.retCode;
  if (code === 10001) return 'unlisted';
  if (code !== 0) return 'unreachable';
  return bybitRows(r.body).length === 0 ? 'unlisted' : parse(r.body);
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * One round of requests covering `t0..t1` (at most 8 h). Bybit's coins are priced in USD with Binance's implied price
 * at the same timestamp, else `fallbackPrice` (a 1-minute candle close), else that point is dropped.
 */
export async function fetchPositioning(
  coin: string, t0: number, t1: number, fetchFn: typeof fetch = fetch, fallbackPrice?: (t: number) => number | null,
): Promise<PositioningData> {
  const n = clamp(Math.ceil((t1 - t0) / STEP_MS) + 1, REFRESH_LIMIT, HISTORY_POINTS);
  const sym = `${coin}USDT`;
  const bn = 'https://fapi.binance.com/futures/data';
  const by = 'https://api.bybit.com/v5/market';
  const get = (u: string) => getJson(u, fetchFn);

  const oiChain = (async () => {
    const binRaw = await get(`${bn}/openInterestHist?symbol=${sym}&period=5m&limit=${n}`);
    const binance = binanceSeries(binRaw, parseBinanceOiHist);
    const prices = Array.isArray(binRaw?.body) ? binancePrices(binRaw.body) : new Map<number, number>();
    const bybRaw = await get(`${by}/open-interest?category=linear&symbol=${sym}&intervalTime=5min&limit=${n}`);
    const bybit = bybitSeries(bybRaw, j => parseBybitOi(j, t => prices.get(t) ?? fallbackPrice?.(t) ?? null));
    return { binance, bybit };
  })();
  const [oi, binanceAccounts, binanceTop, bybitAccounts] = await Promise.all([
    oiChain,
    get(`${bn}/globalLongShortAccountRatio?symbol=${sym}&period=5m&limit=${n}`).then(r => binanceSeries(r, parseBinanceLs)),
    get(`${bn}/topLongShortPositionRatio?symbol=${sym}&period=5m&limit=${n}`).then(r => binanceSeries(r, parseBinanceLs)),
    get(`${by}/account-ratio?category=linear&symbol=${sym}&period=5min&limit=${n}`).then(r => bybitSeries(r, parseBybitLs)),
  ]);
  return { oi, ls: { binanceAccounts, binanceTop, bybitAccounts } };
}

/**
 * Binance + Bybit open interest on the 5-minute grid. When both answered and one skips a timestamp, its previous value
 * is carried forward one step at most; otherwise the timestamp is dropped, so the sum never dips for a missing point.
 * One venue alone is returned as is.
 */
export function sumOi(oi: PositioningData['oi']): OiPoint[] {
  const { binance, bybit } = oi;
  if (!Array.isArray(binance)) return Array.isArray(bybit) ? bybit : [];
  if (!Array.isArray(bybit)) return binance;
  const times = [...new Set([...binance, ...bybit].map(p => p.t))].sort((a, b) => a - b);
  const ia = { i: 0 }, ib = { i: 0 };
  const advance = (s: OiPoint[], c: { i: number }, t: number): number | null => {
    while (c.i < s.length && s[c.i]!.t <= t) c.i++;
    const last = c.i > 0 ? s[c.i - 1]! : null;
    return last && t - last.t <= STEP_MS ? last.usd : null;
  };
  const out: OiPoint[] = [];
  for (const t of times) {
    const a = advance(binance, ia, t), b = advance(bybit, ib, t);
    if (a !== null && b !== null) out.push({ t, usd: a + b });
  }
  return out;
}

function mergeSeries<T extends { t: number }>(old: Series<T>, next: Series<T>): Series<T> {
  if (!Array.isArray(next)) return Array.isArray(old) ? old : next; // a failed refresh keeps what we have
  if (!Array.isArray(old)) return next;
  const byT = new Map<number, T>();
  for (const p of old) byT.set(p.t, p);
  for (const p of next) byT.set(p.t, p);
  return [...byT.values()].sort((a, b) => a.t - b.t).slice(-HISTORY_POINTS - 8);
}

export function mergePositioning(old: PositioningData, next: PositioningData): PositioningData {
  return {
    oi: { binance: mergeSeries(old.oi.binance, next.oi.binance), bybit: mergeSeries(old.oi.bybit, next.oi.bybit) },
    ls: {
      binanceAccounts: mergeSeries(old.ls.binanceAccounts, next.ls.binanceAccounts),
      binanceTop: mergeSeries(old.ls.binanceTop, next.ls.binanceTop),
      bybitAccounts: mergeSeries(old.ls.bybitAccounts, next.ls.bybitAccounts),
    },
  };
}

/**
 * 8 h of history on start, then the latest few points every 60 s merged by timestamp. While a venue failed or holds
 * under half the history, the 60 s round asks for the 8 h window again (a coin a venue does not list is left alone).
 */
export class PositioningPoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private busy = false;
  private data: PositioningData | null = null;

  constructor(
    private readonly coin: string, private readonly onData: (d: PositioningData) => void,
    private readonly fetchFn: typeof fetch = (...a) => fetch(...a), private readonly fallbackPrice?: (t: number) => number | null,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), REFRESH_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** True until every listed series holds a real history: a failed or short first fetch is asked for again. */
  private needsHistory(): boolean {
    const d = this.data;
    if (!d) return true;
    const all: Array<Series<unknown>> = [d.oi.binance, d.oi.bybit, d.ls.binanceAccounts, d.ls.binanceTop, d.ls.bybitAccounts];
    return all.some(s => s === 'unreachable' || (Array.isArray(s) && s.length < HISTORY_POINTS / 2));
  }

  private async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const window = this.needsHistory() ? HISTORY_WINDOW_MS : 2 * STEP_MS;
      const now = Date.now();
      const next = await fetchPositioning(this.coin, now - window, now, this.fetchFn, this.fallbackPrice);
      if (this.stopped) return;
      this.data = this.data ? mergePositioning(this.data, next) : next;
      this.onData(this.data);
    } finally { this.busy = false; }
  }
}
