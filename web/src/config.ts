import type { Coin, LevelType, VenueId, VenueKind, VenueQuote } from './types';

export const COINS: Coin[] = ['BTC', 'ETH'];
/** The tape's size chip per coin: prints at or above this are the ones worth keeping longer. */
export const CHIP_USD = (coin: Coin) => coin === 'BTC' ? 25_000 : 10_000;

// Strip lane order: perps first, then spot. Deribit perp, Kraken and Bitfinex join in Task 24.
export const VENUES: { id: VenueId; label: string; kind: VenueKind; quote: VenueQuote }[] = [
  { id: 'binance_perp', label: 'Binance perp', kind: 'perp', quote: 'USDT' },
  { id: 'bybit_perp', label: 'Bybit perp', kind: 'perp', quote: 'USDT' },
  { id: 'okx_perp', label: 'OKX perp', kind: 'perp', quote: 'USDT' },
  { id: 'bitget_perp', label: 'Bitget perp', kind: 'perp', quote: 'USDT' },
  { id: 'deribit_perp', label: 'Deribit perp', kind: 'perp', quote: 'USD' },
  { id: 'hyperliquid_perp', label: 'Hyperliquid perp', kind: 'perp', quote: 'USDC' },
  { id: 'binance_spot', label: 'Binance spot', kind: 'spot', quote: 'USDT' },
  { id: 'bybit_spot', label: 'Bybit spot', kind: 'spot', quote: 'USDT' },
  { id: 'okx_spot', label: 'OKX spot', kind: 'spot', quote: 'USDT' },
  { id: 'coinbase_spot', label: 'Coinbase', kind: 'spot', quote: 'USD' },
  { id: 'kraken_spot', label: 'Kraken', kind: 'spot', quote: 'USD' },
  { id: 'bitfinex_spot', label: 'Bitfinex', kind: 'spot', quote: 'USD' },
];

export const LEVEL_TYPES: LevelType[] = [
  'liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster', 'stop_pool', 'pivot', 'round', 'wall',
];

export const MIN_PAIRS = 20;
export const STALE_AFTER_MIN = 15;
export const DATA_BASE = 'https://raw.githubusercontent.com/Saurabhmishrra/tape-reading-crypto/refs/heads/data';
export const DRAWER_DEFAULT_FRAC = 0.38;
