export type Coin = string;
export type VenueId =
  | 'binance_perp' | 'binance_spot' | 'bybit_perp' | 'bybit_spot' | 'okx_perp' | 'okx_spot' | 'bitget_perp'
  | 'deribit_perp' | 'hyperliquid_perp' | 'coinbase_spot' | 'kraken_spot' | 'bitfinex_spot';
export type VenueKind = 'perp' | 'spot';
export type VenueQuote = 'USDT' | 'USD' | 'USDC';
export type LevelType =
  | 'liq_cluster' | 'stop_cluster' | 'forced_flow' | 'tp_cluster' | 'stop_pool' | 'pivot' | 'round' | 'wall';
export type Scope = 'everyone' | 'pnl' | null;
export type LevelSide = 'support' | 'resistance';
export type Verdict = 'beats' | 'worse' | 'not_confirmed' | 'unclear' | 'too_few';

/** Taker side. */
export interface Trade { venue: VenueId; coin: Coin; t: number; px: number; usd: number; side: 'buy' | 'sell'; id?: string }
/** `side` is the liquidated position. */
export interface Liq { venue: VenueId; coin: Coin; t: number; px: number; usd: number; side: 'long' | 'short' }
export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
export interface GridColumn {
  t: number; p0: number; bin: number; bids: Float32Array; asks: Float32Array;
  reach?: [low: number, high: number]; archivedVenues?: number;
}

export interface Level {
  id: string;
  coin: Coin;
  type: LevelType;
  scope: Scope;
  side: LevelSide;
  price: number;
  lo: number;
  hi: number;
  far: number | null;
  usd: number | null;
  name: string | null;
  source: 'hyperliquid' | VenueId;
}

/** Position skew of the tracked Hyperliquid wallets (whole USD, upnl may be negative). */
export interface LiqSkew {
  long_usd: number; short_usd: number; long_upnl_usd: number; short_upnl_usd: number;
  long_in_profit_usd: number; short_in_profit_usd: number; long_wallets: number; short_wallets: number;
}
/** Liquidation map: bin i covers [p0 + i * bin, p0 + (i + 1) * bin); every array has `n` whole-USD entries. */
export interface LiqMap {
  bin: number; p0: number; n: number; range: number;
  long_liq: number[]; short_liq: number[]; long_stop: number[]; short_stop: number[];
  long_tp: number[]; short_tp: number[]; long_entry: number[]; short_entry: number[];
  skew: LiqSkew;
}
export interface CoinLevels {
  price: number;
  coverage: { map_usd: number; oi_usd: number; share: number };
  levels: Level[];
  /** Optional: older grader output has none. Validate with `parseLiqMap` before use. */
  map?: LiqMap;
}
export interface LevelsFile {
  version: 1;
  generated_ms: number;
  snapshot_ms: number;
  coins: Record<'BTC' | 'ETH', CoinLevels> & Partial<Record<Coin, CoinLevels>>;
}

export interface ScoreRow {
  coin: Coin;
  type: LevelType;
  scope: Scope;
  side: LevelSide | '*';
  bucket: string;
  n: number;
  blocks: number;
  held_real: number;
  held_placebo: number;
  d_held: number;
  ci: [number, number] | null;
  holdout_mean: number | null;
  verdict: Verdict;
  confirmed: boolean;
  /** Discovery interval excludes 0; absent on the reference scorecard, which keeps its original rule. */
  exploratory?: boolean;
  swept_real: number | null;
  swept_placebo: number | null;
  rev15_median_bps: number | null;
  rev60_median_bps: number | null;
  pulled_share: number | null;
}
export interface Scorecard {
  version: 1;
  source: 'grader' | 'tape_reader' | 'device';
  generated_ms: number;
  window: { from_ms: number; to_ms: number; days: number };
  rows: ScoreRow[];
}

export interface Meta {
  version: 1;
  run_started_ms: number;
  run_ended_ms: number;
  watermark_ms: number;
  wallets_known: number;
  wallets_polled: number;
  orders_polled: number;
  weight_used: number;
  coverage: Record<Coin, number>;
  candles_processed: number;
  episodes_open: number;
  episodes_closed: number;
  gaps: { from_ms: number; to_ms: number }[];
  errors: string[];
}

export interface EpisodeRow {
  id: string;
  parent_id: string | null;
  placebo: boolean;
  coin: Coin;
  type: LevelType;
  scope: Scope;
  side: LevelSide;
  bucket: string;
  level: number;
  far: number | null;
  ref_px: number;
  open_ms: number;
  close_ms: number;
  label: 'held' | 'front_run_hold' | 'broken' | 'swept' | 'pulled' | 'none';
  touched: boolean;
  swept_ms: number | null;
  rev15_bps: number | null;
  rev60_bps: number | null;
  mfe15_bps: number;
  mae15_bps: number;
  mfe60_bps: number;
  mae60_bps: number;
  snapshot_age_s: number | null;
  status: 'closed' | 'stale';
}
