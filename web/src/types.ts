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

export interface CoinLevels {
  price: number;
  coverage: { map_usd: number; oi_usd: number; share: number };
  levels: Level[];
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
