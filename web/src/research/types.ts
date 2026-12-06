import type { BookState } from '../book/venueBook';
import type { BookMsg } from '../feeds/types';
import type { Coin, Liq, Trade, VenueId } from '../types';
import type { StudySample } from './study';
import type { BookClock } from './freshness';

export type CaptureEvent = { at: number } & (
  | { kind: 'book'; book: BookMsg; clock: BookClock }
  | { kind: 'supplement'; book: BookMsg | null }
  | { kind: 'trade'; trade: Trade }
  | { kind: 'liquidation'; liquidation: Liq }
  | { kind: 'checkpoint'; books: Array<{ state: BookState; clock: BookClock | null }> }
  | { kind: 'boundary'; venue: VenueId; channel: 'book' | 'trade'; reason: 'reconnect' | 'sequence' | 'stale' | 'reset'; missing?: [number, number] }
  | { kind: 'rejected'; venue: VenueId; channel: 'book' | 'trade' | 'liquidation'; reason: 'late' | 'duplicate' | 'unlinked'; exchange: number; id?: string }
  | { kind: 'derivative'; context: DerivativeContext }
);

export interface DerivativeContext {
  venue: VenueId;
  at: number;
  exchange: number | null;
  oiBase: number;
  mark: number;
  funding: number;
  intervalHours: number | null;
}

export interface CaptureChunk {
  coin: Coin;
  session: string;
  number: number;
  start: number;
  end: number;
  events: CaptureEvent[];
  samples: StudySample[];
}

export interface CaptureHealth {
  state: 'recording' | 'unavailable' | 'overflow' | 'storage error';
  events: number;
  rejected: number;
  duplicates: number;
  late: number;
  unlinked: number;
  gaps: number;
}
