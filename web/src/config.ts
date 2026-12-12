import type { Coin, LevelType, VenueId, VenueKind, VenueQuote } from './types';

/**
 * Price rounding for Hyperliquid's rounded l2Book, so that its 20 levels per side span about 3%. Probed live on 7 Dec 2026
 * (BTC near 46,000, ETH near 1,450): BTC 3 gives about 4.2%, 4 gives 0.4%; ETH 3 gives 13%, 4 gives 1.35%.
 * The span scales with price, so re-probe if either coin moves by half. Shared by the feed and the heat grid.
 */
export const nSigFigsFor = (coin: Coin) => coin === 'BTC' ? 3 : 4;

export const COINS: Coin[] = ['BTC', 'ETH'];
/** The tape's size chip per coin: prints at or above this are the ones worth keeping longer. */
export const CHIP_USD = (coin: Coin) => coin === 'BTC' ? 25_000 : 10_000;
/** The bold-size mark on the tape; the store also protects prints this big for a while. */
export const BIG_USD = (coin: Coin) => coin === 'BTC' ? 200_000 : 100_000;
/** A print this size pins above the tape for WHALE_PIN_MS, so a burst cannot bury it. */
export const WHALE_USD = (coin: Coin) => coin === 'BTC' ? 1_000_000 : coin === 'ETH' ? 500_000 : 250_000;
export const WHALE_PIN_MS = 15_000;

// The CVD archive uses this order for its venue bit mask.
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

export type MarketScope = 'all' | VenueKind;
const kinds = new Map(VENUES.map(v => [v.id, v.kind]));
export const matchesScope = (venue: VenueId, scope: MarketScope) => scope === 'all' || kinds.get(venue) === scope;

export const LEVEL_TYPES: LevelType[] = [
  'liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster', 'stop_pool', 'pivot', 'round', 'wall',
];

export const TAPE_LIMITS = { tapePrints: 400, bigPrints: 120, cascadePrints: 60, cascadeMs: 120_000 } as const;
export const STALE_AFTER_MIN = 15;
export const DATA_BASE = 'https://raw.githubusercontent.com/Saurabhmishrra/tape-reading-crypto/refs/heads/data';
export const DRAWER_DEFAULT_FRAC = 0.38;
