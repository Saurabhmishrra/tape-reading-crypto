import type { BookState } from '../book/venueBook';
import type { BookMsg } from '../feeds/types';
import type { Coin, Liq, Trade, VenueId } from '../types';
import type { StudySample } from './study';
import type { BookClock } from '../engine/freshness';

export type CaptureEvent = { at: number } & (
  | { kind: 'book'; book: BookMsg; clock: BookClock }
  | { kind: 'supplement'; book: BookMsg | null }
  | { kind: 'trade'; trade: Trade }
  | { kind: 'liquidation'; liquidation: Liq }
  | { kind: 'checkpoint'; books: Array<{ state: BookState; clock: BookClock | null }>;
      rounded?: { state: BookState; clock: BookClock | null } }
  | { kind: 'boundary'; venue: VenueId; channel: 'book' | 'trade'; reason: 'reconnect' | 'sequence' | 'checksum' | 'stale' | 'reset'; precision?: 'rounded'; missing?: [number, number] }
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
  state: 'ready' | 'unavailable' | 'overflow' | 'storage error';
  /** True only while the user has asked for recording and nothing has stopped it. */
  recording: boolean;
  /** Time covered by retained recording sessions for this coin, in ms; 0 when nothing is stored. */
  retainedMs: number;
  events: number;
  rejected: number;
  duplicates: number;
  late: number;
  unlinked: number;
  gaps: number;
}

/** A best price that was refilled at least twice right after taker hits; `side` is the book side that held. */
export interface Absorb {
  t: number;
  venue: VenueId;
  side: 'bid' | 'ask';
  px: number;
  refills: number;
  takerUsd: number;
}
