import { jsonAt, positive, type Wire } from '../feeds/types';
import type { Coin } from '../types';
import type { DerivativeContext } from './types';

type Metrics = Pick<DerivativeContext, 'oiBase' | 'mark' | 'funding' | 'intervalHours' | 'exchange'>;

export function hyperliquidContext(data: Wire, at: number): DerivativeContext | null {
  return context('hyperliquid_perp', at, { oiBase: Number(data.openInterest), mark: Number(data.markPx),
    funding: Number(data.funding), intervalHours: 1, exchange: null });
}

function context(venue: DerivativeContext['venue'], at: number, value: Metrics): DerivativeContext | null {
  if (!positive(value.mark) || !Number.isFinite(value.oiBase) || value.oiBase < 0 || !Number.isFinite(value.funding)) return null;
  return { venue, at, ...value };
}

export async function derivativeSnapshots(coin: Coin, emit: (value: DerivativeContext) => void) {
  const symbol = `${coin}USDT`, swap = `${coin}-USDT-SWAP`;
  const requests = [
    async () => {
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
    async () => {
      const d = await jsonAt(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`);
      const row = d.result?.list?.[0];
      if (!row) return null;
      return context('bybit_perp', Date.now(), { oiBase: Number(row.openInterest), mark: Number(row.markPrice),
        funding: Number(row.fundingRate), intervalHours: Number(row.fundingIntervalHour) || null, exchange: Number(d.time) || null });
    },
    async () => {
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
        exchange: Math.min(Number(o.ts), Number(p.ts), Number(f.ts)) || null });
    },
  ];
  await Promise.allSettled(requests.map(async read => {
    const value = await read();
    if (value) emit(value);
  }));
}
