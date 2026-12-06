import type { Coin, Candle, GridColumn, Level, Liq, Scorecard, Trade, VenueId } from '../types';
import type { Order } from '../feeds/types';
import type { VenueQuality } from '../quality/metrics';
import type { FlowRow } from '../research/flow';
import type { Absorb, CaptureHealth, DerivativeContext } from '../research/types';
import type { Wall } from '../walls/wallRegistry';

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
