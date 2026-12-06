import type { Coin, Candle, GridColumn, Level, Liq, Scorecard, Trade, VenueId } from '../types';
import type { Order } from '../feeds/types';
import type { VenueQuality } from '../quality/metrics';
import type { FlowRow } from '../research/flow';
import type { Absorb, CaptureHealth, DerivativeContext } from '../research/types';
import type { Wall } from '../walls/wallRegistry';

/**
 * A running count, not a one-off: the first item comes at the 2nd refill, then another follows every later refill
 * of the same cohort with the updated `refills` and cumulative `takerUsd`. `t` is the time of the taker hit that
 * opened the cohort and never changes, so (venue, side, px, t) identifies a cohort and a consumer replaces the
 * earlier item.
 */
export type { Absorb };
export type WorkerIn = { kind: 'start' | 'setCoin'; coin: Coin } | { kind: 'levels'; levels: Level[] }
  | { kind: 'record'; on: boolean } | { kind: 'visibility'; hidden: boolean };
export interface DepthQuote { venue: VenueId; bids: Order[]; asks: Order[]; t: number }
export type FeedStatus = { id: VenueId; state: 'up' | 'gap' | 'down'; lagMs: number | null; receivedMs: number | null; exchangeMs: number | null };

export type WorkerOut = { coin: Coin } & (
  | { kind: 'column'; col: GridColumn }
  | { kind: 'gap'; range: [number, number] }
  | { kind: 'tick'; t: number; px: number; venue: VenueId }
  | { kind: 'candles'; candles: Candle[] }
  | { kind: 'prints' | 'tape'; items: Trade[] }
  | { kind: 'liqs'; items: Liq[] }
  | { kind: 'absorb'; items: Absorb[] }
  | { kind: 'status'; venues: FeedStatus[]; reference: VenueId | null }
  | { kind: 'depth'; quotes: DepthQuote[] }
  | { kind: 'flow'; rows: FlowRow[]; basisVenue: VenueId | null; context: DerivativeContext[]; capture: CaptureHealth; venues: FeedStatus[] }
  | { kind: 'quality'; rows: VenueQuality[] }
  | { kind: 'walls'; walls: Wall[] }
  | { kind: 'device'; scorecard: Scorecard | null }
);
