import { DATA_BASE, VENUES } from '../config';
import type { Coin, VenueId } from '../types';

export const MIN_OPEN_INTEREST = 10_000_000;
export const MARKET_REFRESH_MS = 5 * 60_000;
const PRICE = /^[A-Za-z0-9_]{1,28}$/;
const ASSET = /^[A-Z0-9]{1,18}$/;
const BASE = import.meta.env.VITE_MARKET_CATALOG || DATA_BASE.replace(/\/data$/, '/market-data') + '/markets.json';

export interface FeedMarket { wire: string; units: number; scale: number; linear: boolean }
export interface MarketEntry {
  coin: Coin;
  oi_usd: number;
  price: number;
  oi: Partial<Record<VenueId, number>>;
  feeds: Partial<Record<VenueId, FeedMarket>>;
}
export interface MarketCatalog { generated_ms: number; markets: MarketEntry[] }

// Also guard old publications cached during the transition. See grader/markets.py.
const incompatible = new Map<string, VenueId>([
  ['META', 'coinbase_spot'], ['LIT', 'kraken_spot'], ['QNT', 'okx_perp'], ['OPENAI', 'okx_perp'],
]);

const known = new Map<Coin, MarketEntry>();
export function rememberMarket(market: MarketEntry) {
  known.set(market.coin, market);
}
export const marketFor = (coin: Coin) => known.get(coin);
export const isGraderCoin = (coin: Coin) => coin === 'BTC' || coin === 'ETH';

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function parseMarketCatalog(value: unknown, now = Date.now()): MarketCatalog {
  const payload = object(value);
  if (payload?.version !== 1 || !positive(payload.generated_ms) || payload.generated_ms > now + 60_000
      || !Array.isArray(payload.markets)) throw new Error('Invalid market snapshot');
  const entries = new Map<Coin, MarketEntry>();
  const extra = Array.isArray(payload.additional_markets) ? payload.additional_markets : [];
  for (const raw of [...extra, ...payload.markets]) {
    const item = object(raw);
    if (!item || typeof item.coin !== 'string' || !ASSET.test(item.coin) ||
        !positive(item.price) || !positive(item.oi_usd) || item.oi_usd <= MIN_OPEN_INTEREST) continue;
    const oi: MarketEntry['oi'] = {}, feeds: MarketEntry['feeds'] = {};
    const specs = object(item.feeds), totals = object(item.oi);
    for (const { id, kind } of VENUES) {
      const spec = object(specs?.[id]);
      if (spec && typeof spec.wire === 'string' && PRICE.test(spec.wire)
          && positive(spec.units) && positive(spec.scale) && typeof spec.linear === 'boolean') {
        feeds[id] = { wire: spec.wire, units: spec.units, scale: spec.scale, linear: spec.linear };
      }
      const total = totals?.[id];
      if (kind === 'perp' && positive(total)) oi[id] = total;
    }
    const sum = Object.values(oi).reduce((total, part) => total + part, 0);
    if (Math.abs(sum - item.oi_usd) > 4 || !Object.keys(feeds).some(id => id.endsWith('_perp'))) continue;
    const excluded = incompatible.get(item.coin);
    let usd = item.oi_usd;
    if (excluded) {
      usd -= oi[excluded] ?? 0;
      delete oi[excluded];
      delete feeds[excluded];
    }
    if (usd > MIN_OPEN_INTEREST && VENUES.some(v => v.kind === 'perp' && feeds[v.id] && oi[v.id])) {
      entries.set(item.coin, { coin: item.coin, price: item.price, oi_usd: usd, feeds, oi });
    }
  }
  if (entries.size === 0) throw new Error('No eligible markets in snapshot');
  return { generated_ms: payload.generated_ms, markets: [...entries.values()].sort((a, b) => b.oi_usd - a.oi_usd) };
}

export async function loadMarketCatalog(fetchFn = fetch, endpoint = BASE): Promise<MarketCatalog> {
  const response = await fetchFn(endpoint, { cache: 'no-cache', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Market catalog HTTP ${response.status}`);
  return parseMarketCatalog(await response.json());
}

export interface MarketTotal { t: number; usd: number }
export const TOTAL_MAX_AGE = 180_000;

/** Match the recorder's exact set of perpetual contracts, including lot-prefixed wires. */
export function readMarketTotals(raw: unknown, catalog: MarketCatalog, now: number) {
  const data = object(raw);
  const rows = data?.version === 1 && object(data.totals);
  const totals = new Map<Coin, MarketTotal>();
  if (!rows) return totals;
  for (const { coin, feeds } of catalog.markets) {
    const row = rows[coin];
    if (!Array.isArray(row) || row.length !== 3) continue;
    const [key, t, usd] = row;
    if (!Number.isSafeInteger(t) || t % 60_000 || t > now || now - t > TOTAL_MAX_AGE || !positive(usd)) continue;
    const signature = VENUES.filter(v => v.kind === 'perp' && feeds[v.id])
      .map(v => `${v.id}:${feeds[v.id]!.wire}`).sort().join(',');
    if (signature === key) totals.set(coin, { t, usd });
  }
  return totals;
}
