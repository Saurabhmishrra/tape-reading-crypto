import { BIG_USD, CHIP_USD, TAPE_LIMITS, type MarketScope } from '../config';
import type { Coin, Scorecard, Trade, VenueId } from '../types';
import type { RemoteData } from '../data/remote';
import type { GradedLevel } from '../ui/map/renderer';
import type { Wall } from '../walls/wallRegistry';
import type { Absorb, FeedStatus, Sweep, WorkerOut } from '../worker/protocol';
import type { Hit } from './hits';
import type { Algo, AlgoKind } from '../engine/algos';

export type Msg<K extends WorkerOut['kind']> = Extract<WorkerOut, { kind: K }>;

/** Entries of the tape rail. Prints and notes live in separate buffers so a print flood cannot evict notes. */
export type TapePrint = { kind: 'print' } & Trade;
export type TapeNote =
  | ({ kind: 'sweep' } & Sweep)
  | ({ kind: 'hit' } & Hit)
  | ({ kind: 'absorb' } & Absorb)
  | ({ kind: 'algo'; type: AlgoKind } & Omit<Algo, 'kind'>);
export type TapeItem = TapePrint | TapeNote;

/** Newest-first merge by `t` (stable: on a tie, prints come before notes), at most `limit` entries. */
export function mergeTape(prints: TapePrint[], notes: TapeNote[], limit: number): TapeItem[] {
  return [...prints, ...notes].sort((a, b) => b.t - a.t).slice(0, limit);
}

export interface AppState {
  marketScope: MarketScope;
  coin: Coin;
  /** Bumped by every coin switch, so late async results can tell they are stale. */
  epoch: number;
  reference: Scorecard | null;
  remote: RemoteData | undefined;
  device: Scorecard | null;
  walls: Wall[];
  gradedLevels: GradedLevel[];
  lastPx: number;
  statuses: FeedStatus[];
  referenceVenue: VenueId | null;
  pace: Msg<'pace'> | null;
  ladder: Msg<'ladder'> | null;
  /** Survives a coin switch; the worker resets to 'all', so the wiring re-posts it. */
  ladderVenue: VenueId | 'all';
  sweeps: Sweep[];
  absorbs: Absorb[];
  hits: Hit[];
  /** Newest first, prints only. */
  tapePrints: TapePrint[];
  /** Newest first: sweeps, hits, absorbs. */
  tapeNotes: TapeNote[];
}

/** Same floors as print hits. */
const absorbNoteUsd = (coin: Coin) => coin === 'BTC' ? 100_000 : 50_000;
export const CAPS = { sweeps: 200, absorbs: 200, hits: 200, ...TAPE_LIMITS, tapeNotes: 200 } as const;

const perCoin = (): Partial<AppState> => ({
  device: null, walls: [], gradedLevels: [], lastPx: 0, statuses: [], referenceVenue: null, pace: null,
  ladder: null, sweeps: [], absorbs: [], hits: [], tapePrints: [], tapeNotes: [],
});

const cohort = (a: Absorb) => `${a.venue}|${a.side}|${a.px}|${a.t}`;
const newest = <T>(items: T[], cap: number) => items.length > cap ? items.slice(items.length - cap) : items;

export function createStore(coin: Coin = 'BTC') {
  let state: AppState = {
    coin, marketScope: 'all', epoch: 0, reference: null, remote: undefined, ...perCoin() as Pick<AppState, 'device' | 'walls' | 'gradedLevels'
    | 'lastPx' | 'statuses' | 'referenceVenue' | 'pace' | 'ladder' | 'sweeps' | 'absorbs' | 'hits' | 'tapePrints' | 'tapeNotes'>,
    ladderVenue: 'all',
  };
  const listeners = new Map<keyof AppState, Set<(value: never) => void>>();

  function set(patch: Partial<AppState>) {
    const changed: (keyof AppState)[] = [];
    for (const key of Object.keys(patch) as (keyof AppState)[]) {
      if (state[key] !== patch[key]) changed.push(key);
    }
    state = { ...state, ...patch };
    for (const key of changed) {
      for (const fn of [...listeners.get(key) ?? []]) (fn as (value: unknown) => void)(state[key]);
    }
  }

  const store = {
    get: (): AppState => state,
    set,
    on<K extends keyof AppState>(key: K, fn: (value: AppState[K]) => void): () => void {
      const set = listeners.get(key) ?? listeners.set(key, new Set()).get(key)!;
      set.add(fn as (value: never) => void);
      return () => { set.delete(fn as (value: never) => void); };
    },
    /** Clears every per-coin field; `ladderVenue` and the remote data stay. */
    setCoin(next: Coin) { set({ ...perCoin(), coin: next, epoch: state.epoch + 1 }); },
    pushSweeps(items: Sweep[]) {
      if (!items.length) return;
      set({ sweeps: newest([...state.sweeps, ...items], CAPS.sweeps), tapeNotes: addNotes(items.map(s => ({ ...s, kind: 'sweep' }))) });
    },
    pushHits(items: Hit[]) {
      if (!items.length) return;
      set({ hits: newest([...state.hits, ...items], CAPS.hits), tapeNotes: addNotes(items.map(h => ({ ...h, kind: 'hit' }))) });
    },
    /**
     * Upserts by (venue, side, px, t): a re-emit replaces the earlier item and updates its tape entry in place.
     * A cohort becomes a tape note once its cumulative taker USD reaches the displayed print floor.
     */
    pushAbsorbs(items: Absorb[]) {
      if (!items.length) return;
      const absorbs = [...state.absorbs];
      const tape = [...state.tapeNotes];
      const fresh: TapeNote[] = [];
      for (const item of items) {
        const at = absorbs.findIndex(a => cohort(a) === cohort(item));
        if (at >= 0) absorbs[at] = item; else absorbs.push(item);
        const note: TapeNote = { ...item, kind: 'absorb' };
        const spot = tape.findIndex(n => n.kind === 'absorb' && cohort(n) === cohort(item));
        const pending = fresh.findIndex(n => n.kind === 'absorb' && cohort(n) === cohort(item));
        if (spot >= 0) tape[spot] = note;
        else if (pending >= 0) fresh[pending] = note;
        else if (item.takerUsd >= absorbNoteUsd(state.coin)) fresh.push(note);
      }
      set({ absorbs: newest(absorbs, CAPS.absorbs), tapeNotes: addNotes(fresh, tape) });
    },
    /** Upserts by id: a running algo replaces its earlier note in place; a new one joins the notes. */
    pushAlgos(items: Algo[]) {
      if (!items.length) return;
      const tape = [...state.tapeNotes];
      const fresh: TapeNote[] = [];
      for (const item of items) {
        const { kind: type, ...rest } = item;
        const note: TapeNote = { ...rest, kind: 'algo', type };
        const spot = tape.findIndex(n => n.kind === 'algo' && n.id === item.id);
        const pending = fresh.findIndex(n => n.kind === 'algo' && n.id === item.id);
        if (spot >= 0) tape[spot] = note;
        else if (pending >= 0) fresh[pending] = note;
        else fresh.push(note);
      }
      set({ tapeNotes: addNotes(fresh, tape) });
    },
    pushTape(items: Trade[]) {
      if (!items.length) return;
      const added = items.map((t): TapePrint => ({ ...t, kind: 'print' }));
      // The newest 400 of any size, plus the newest 120 at or above the chip size even when older than that.
      const all = [...added, ...state.tapePrints].sort((a, b) => b.t - a.t);
      const floor = CHIP_USD(state.coin);
      const keep = new Set(all.slice(0, CAPS.tapePrints));
      let big = all.slice(0, CAPS.tapePrints).filter(p => p.usd >= floor).length;
      for (let i = CAPS.tapePrints; i < all.length && big < CAPS.bigPrints; i++) {
        if (all[i]!.usd >= floor) { keep.add(all[i]!); big++; }
      }
      // A cascade must not drop its biggest prints: keep up to 60 extra prints of BIG size within 120 s of the newest.
      const bigFloor = BIG_USD(state.coin), newest = all[0]!.t;
      let extra = 0;
      for (let i = CAPS.tapePrints; i < all.length && extra < CAPS.cascadePrints; i++) {
        const p = all[i]!;
        if (newest - p.t > CAPS.cascadeMs) break;
        if (!keep.has(p) && p.usd >= bigFloor) { keep.add(p); extra++; }
      }
      set({ tapePrints: all.filter(p => keep.has(p)) });
    },
  };

  /** Merge into the notes, newest first by `t` (stable), keeping 200. */
  function addNotes(items: TapeNote[], base = state.tapeNotes): TapeNote[] {
    if (!items.length) return base;
    return [...items, ...base].sort((a, b) => b.t - a.t).slice(0, CAPS.tapeNotes);
  }
  return store;
}

export type Store = ReturnType<typeof createStore>;
