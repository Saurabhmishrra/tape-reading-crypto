import { CHIP_USD, VENUES } from '../../config';
import type { Coin, VenueId } from '../../types';
import { priceDigits } from '../../app/ladderModel';

/** Short venue names for the tape's 82 px column. */
const SHORT: Record<VenueId, string> = {
  binance_perp: 'BN perp', binance_spot: 'BN spot', bybit_perp: 'Bybit', okx_perp: 'OKX', coinbase_spot: 'CB',
  hyperliquid_perp: 'HL', bybit_spot: 'Bybit spot', okx_spot: 'OKX spot', bitget_perp: 'Bitget',
  deribit_perp: 'Deribit', kraken_spot: 'Kraken', bitfinex_spot: 'Bitfinex',
};
export const shortVenue = (id: VenueId): string => SHORT[id] ?? id;
export const venueLabel = (id: VenueId): string => VENUES.find(v => v.id === id)?.label ?? id;

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
/** UTC milliseconds as hh:mm:ss in IST. */
export const istClock = (ms: number): string => clock.format(ms);

/** Whole dollars on BTC, cents on ETH. */
export const fmtPx = (coin: Coin, v: number): string => v.toLocaleString('en-US', coin === 'BTC'
  ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: priceDigits(v) });

/** Print floors for the tape: the middle chip and the bold-size mark. */
export { CHIP_USD };
export const BIG_USD = (coin: Coin) => coin === 'BTC' ? 200_000 : 100_000;
