import type { Coin, LevelType, VenueId } from './types';

export const COINS: Coin[] = ['BTC', 'ETH'];

export const VENUES: { id: VenueId; label: string }[] = [
  { id: 'binance_perp', label: 'Binance perp' },
  { id: 'binance_spot', label: 'Binance spot' },
  { id: 'bybit_perp', label: 'Bybit perp' },
  { id: 'okx_perp', label: 'OKX perp' },
  { id: 'coinbase_spot', label: 'Coinbase spot' },
  { id: 'hyperliquid_perp', label: 'Hyperliquid perp' },
];

export const LEVEL_TYPES: LevelType[] = [
  'liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster', 'stop_pool', 'pivot', 'round', 'wall',
];

export const MIN_PAIRS = 20;
export const STALE_AFTER_MIN = 45;
export const DATA_BASE = 'https://raw.githubusercontent.com/Saurabhmishrra/tape-reading-crypto/data';
export const DRAWER_DEFAULT_FRAC = 0.38;
