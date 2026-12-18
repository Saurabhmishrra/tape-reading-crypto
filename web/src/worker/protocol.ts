import type { PriceQueue } from '../engine/queue';
import type { Algo } from '../engine/algos';
import type { Coin, Candle, GridColumn, Liq, Scorecard, Trade, VenueId } from '../types';
import type { Order } from '../feeds/types';
import type { VenueQuality } from '../quality/metrics';
import type { FlowRow } from '../research/flow';
import type { Absorb, CaptureHealth, DerivativeContext } from '../research/types';
import type { Sweep } from '../engine/sweeps';
import type { LadderOrders } from '../engine/ladder';
import type { Wall } from '../walls/wallRegistry';
import type { MarketEntry } from '../data/markets';

/**
 * A running count, not a one-off: the first item comes at the 2nd refill, then another follows every later refill
 * of the same cohort with the updated `refills` and cumulative `takerUsd`. `t` is the time of the taker hit that
 * opened the cohort and never changes, so (venue, side, px, t) identifies a cohort and a consumer replaces the
 * earlier item.
 */
export type { Absorb, Sweep };
import type { MarketScope } from '../config';
export type WorkerIn = { kind: 'start' | 'setCoin'; coin: Coin; market?: MarketEntry }
  | { kind: 'record'; on: boolean } | { kind: 'visibility'; hidden: boolean }
  | { kind: 'scope'; scope: MarketScope }
  | { kind: 'inspectQueue'; coin: Coin; side: 'bid' | 'ask'; price: number }
  | { kind: 'ladderVenue'; venue: VenueId | 'all' };
export interface DepthQuote { venue: VenueId; bids: Order[]; asks: Order[]; t: number }
export type FeedStatus = { id: VenueId; state: 'up' | 'gap' | 'down' | 'unlisted'; lagMs: number | null; receivedMs: number | null; exchangeMs: number | null };

export type WorkerOut = { coin: Coin; scope?: MarketScope } & (
  | { kind: 'queue'; venue: VenueId | 'all'; side: 'bid' | 'ask'; t: number; rows: PriceQueue[] }
  | { kind: 'column'; col: GridColumn }
  | { kind: 'gap'; range: [number, number] }
  | { kind: 'tick'; t: number; px: number; venue: VenueId }
  | { kind: 'algos'; items: Algo[] }
  | { kind: 'candles'; venue: VenueId; /** First timestamps retained on an incremental update. */ keep?: [number, number]; candles: Candle[]; /** 5-second candles, last 15 minutes, same venue */ short: Candle[] }
  | { kind: 'prints' | 'tape'; items: Trade[] }
  | { kind: 'liqs'; items: Liq[] }
  | { kind: 'absorb'; items: Absorb[] }
  | { kind: 'sweeps'; items: Sweep[] }
  /** Completed 250 ms buckets, bucket-major: index `i * VENUES.length + venueIndex`, USD. */
  | { kind: 'lanes'; t0: number; dt: number; n: number; buy: Float32Array; sell: Float32Array }
  /** `ratio` and `usualPerMin` are null with no baseline; `livePerMin` is null for the first minute. */
  | { kind: 'pace'; ratio: number | null; usualPerMin: number | null; livePerMin: number | null }
  /** ±40 bins from p0 (81 each), USD per bin; traded arrays are taker USD over the last 5 minutes. */
  | { kind: 'ladder'; venue: VenueId | 'all'; t: number; p0: number; bin: number; bids: number[]; asks: number[]; tradedBuy: number[]; tradedSell: number[]; orders?: LadderOrders }
  | { kind: 'status'; venues: FeedStatus[]; reference: VenueId | null }
  | { kind: 'depth'; quotes: DepthQuote[] }
  | { kind: 'flow'; rows: FlowRow[]; basisVenue: VenueId | null; context: DerivativeContext[]; capture: CaptureHealth; venues: FeedStatus[] }
  | { kind: 'quality'; rows: VenueQuality[] }
  | { kind: 'walls'; walls: Wall[] }
  | { kind: 'device'; scorecard: Scorecard | null }
);
