import type { Coin, LevelType, VenueId, VenueKind, VenueQuote } from './types';

export const COINS: Coin[] = ['BTC', 'ETH'];

export const VENUES: { id: VenueId; label: string; kind: VenueKind; quote: VenueQuote }[] = [
  { id: 'binance_perp', label: 'Binance perp', kind: 'perp', quote: 'USDT' },
  { id: 'binance_spot', label: 'Binance spot', kind: 'spot', quote: 'USDT' },
  { id: 'bybit_perp', label: 'Bybit perp', kind: 'perp', quote: 'USDT' },
  { id: 'okx_perp', label: 'OKX perp', kind: 'perp', quote: 'USDT' },
  { id: 'coinbase_spot', label: 'Coinbase spot', kind: 'spot', quote: 'USD' },
  { id: 'hyperliquid_perp', label: 'Hyperliquid perp', kind: 'perp', quote: 'USDC' },
];

export const LEVEL_TYPES: LevelType[] = [
  'liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster', 'stop_pool', 'pivot', 'round', 'wall',
];

export const MIN_PAIRS = 20;
export const STALE_AFTER_MIN = 45;
export const DATA_BASE = 'https://raw.githubusercontent.com/Saurabhmishrra/tape-reading-crypto/data';
export const DRAWER_DEFAULT_FRAC = 0.38;
