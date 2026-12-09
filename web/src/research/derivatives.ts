import { jsonAt, positive, type Wire } from '../feeds/types';
import type { Coin } from '../types';
import type { DerivativeContext } from './types';
import type { MarketEntry } from '../data/markets';

type Metrics = Pick<DerivativeContext, 'oiBase' | 'mark' | 'funding' | 'intervalHours' | 'exchange'>;

export function hyperliquidContext(data: Wire, at: number): DerivativeContext | null {
  return context('hyperliquid_perp', at, { oiBase: Number(data.openInterest), mark: Number(data.markPx),
    funding: Number(data.funding), intervalHours: 1, exchange: null });
}

/** REST backup for the native asset context if its websocket has gone quiet. */
export async function hyperliquidSnapshot(coin: Coin): Promise<DerivativeContext | null> {
  const data = await jsonAt('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  });
  if (!Array.isArray(data)) return null;
  const assets = data[0]?.universe;
  if (!Array.isArray(assets)) return null;
  const index = assets.findIndex(asset => asset.name === coin);
  const metrics = data[1]?.[index];
  return metrics ? hyperliquidContext(metrics, Date.now()) : null;
}

function context(venue: DerivativeContext['venue'], at: number, value: Metrics): DerivativeContext | null {
  if (!positive(value.mark) || !Number.isFinite(value.oiBase) || value.oiBase < 0 || !Number.isFinite(value.funding)) return null;
  return { venue, at, ...value };
}

export async function derivativeSnapshots(coin: Coin, emit: (value: DerivativeContext) => void, market?: MarketEntry) {
  const wire = (venue: DerivativeContext['venue']) => market?.feeds[venue]?.wire ?? coin;
  const requests: Partial<Record<DerivativeContext['venue'], () => Promise<DerivativeContext | null>>> = {
    binance_perp: async () => {
      const symbol = `${wire('binance_perp')}USDT`;
      const [oi, mark, fundingInfo] = await Promise.all([
        jsonAt(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`),
        jsonAt(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`),
        jsonAt('https://fapi.binance.com/fapi/v1/fundingInfo').catch(() => null),
      ]);
      const override = Array.isArray(fundingInfo) ? fundingInfo.find(item => item.symbol === symbol) : null;
      return context('binance_perp', Date.now(), { oiBase: Number(oi.openInterest), mark: Number(mark.markPrice),
        funding: Number(mark.lastFundingRate), intervalHours: fundingInfo ? Number(override?.fundingIntervalHours ?? 8) || null : null,
        exchange: Number(oi.time) && Number(mark.time) ? Math.min(Number(oi.time), Number(mark.time)) : null });
    },
    bybit_perp: async () => {
      const symbol = `${wire('bybit_perp')}USDT`;
      const d = await jsonAt(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`);
      const row = d.result?.list?.[0];
      if (!row) return null;
      return context('bybit_perp', Date.now(), { oiBase: Number(row.singleOpenInterest ?? Number(row.openInterest) / 2), mark: Number(row.markPrice),
        funding: Number(row.fundingRate), intervalHours: Number(row.fundingIntervalHour) || null, exchange: Number(d.time) || null });
    },
    okx_perp: async () => {
      const swap = `${wire('okx_perp')}-USDT-SWAP`;
      const root = 'https://www.okx.com/api/v5/public';
      const [oi, price, funding] = await Promise.all([
        jsonAt(`${root}/open-interest?instType=SWAP&instId=${swap}`),
        jsonAt(`${root}/mark-price?instType=SWAP&instId=${swap}`),
        jsonAt(`${root}/funding-rate?instId=${swap}`),
      ]);
      const o = oi.data?.[0], p = price.data?.[0], f = funding.data?.[0];
      if (!o || !p || !f) return null;
      return context('okx_perp', Date.now(), { oiBase: Number(o.oiCcy), mark: Number(p.markPx),
        funding: Number(f.fundingRate), intervalHours: (Number(f.nextFundingTime) - Number(f.fundingTime)) / 3_600_000 || null,
        exchange: Math.min(Number(o.ts), Number(p.ts)) || null });
    },
    bitget_perp: async () => {
      const symbol = `${wire('bitget_perp')}USDT`;
      const d = await jsonAt(`https://api.bitget.com/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${symbol}`);
      const row = d.data?.[0];
      if (!row || d.code !== '00000') return null;
      return context('bitget_perp', Date.now(), { oiBase: Number(row.holdingAmount), mark: Number(row.markPrice),
        funding: Number(row.fundingRate), intervalHours: null, exchange: Number(row.ts) || null });
    },
    deribit_perp: async () => {
      const instrument = `${wire('deribit_perp')}-PERPETUAL`;
      const d = await jsonAt(`https://www.deribit.com/api/v2/public/get_book_summary_by_instrument?instrument_name=${instrument}`);
      const row = d.result?.[0];
      if (!row) return null;
      const mark = Number(row.mark_price);
      const oi = Number(row.open_interest);
      return context('deribit_perp', Date.now(), { oiBase: market?.feeds.deribit_perp?.linear ? oi : oi / mark, mark,
        funding: Number(row.funding_8h), intervalHours: 8, exchange: Number(row.creation_timestamp) || null });
    },
  };
  await Promise.allSettled(Object.entries(requests).map(async ([venue, read]) => {
    if (market && !market.feeds[venue as DerivativeContext['venue']]) return;
    const value = await read();
    if (value) emit(value);
  }));
}
