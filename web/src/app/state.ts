import type { Coin, Scorecard, Trade, VenueId } from '../types';
import type { RemoteData } from '../data/remote';
import type { GradedLevel } from '../ui/map/renderer';
import type { Wall } from '../walls/wallRegistry';
import type { Absorb, FeedStatus, Sweep, WorkerOut } from '../worker/protocol';
import type { Hit } from './hits';

type Msg<K extends WorkerOut['kind']> = Extract<WorkerOut, { kind: K }>;

/** One entry of the tape rail, newest first. `t` orders it. */
export type TapeItem =
  | ({ kind: 'print' } & Trade)
  | ({ kind: 'sweep' } & Sweep)
  | ({ kind: 'hit' } & Hit)
  | ({ kind: 'absorb' } & Absorb);

export interface AppState {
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
  lanes: Msg<'lanes'> | null;
  ladder: Msg<'ladder'> | null;
  /** Survives a coin switch; the worker resets to 'all', so the wiring re-posts it. */
  ladderVenue: VenueId | 'all';
  sweeps: Sweep[];
  absorbs: Absorb[];
  hits: Hit[];
  tapeItems: TapeItem[];
}

export const CAPS = { sweeps: 200, absorbs: 200, hits: 200, tapeItems: 400 } as const;

const perCoin = (): Partial<AppState> => ({
  device: null, walls: [], gradedLevels: [], lastPx: 0, statuses: [], referenceVenue: null, pace: null, lanes: null,
  ladder: null, sweeps: [], absorbs: [], hits: [], tapeItems: [],
});

const cohort = (a: Absorb) => `${a.venue}|${a.side}|${a.px}|${a.t}`;
const newest = <T>(items: T[], cap: number) => items.length > cap ? items.slice(items.length - cap) : items;

export function createStore(coin: Coin = 'BTC') {
  let state: AppState = {
    coin, epoch: 0, reference: null, remote: undefined, ...perCoin() as Pick<AppState, 'device' | 'walls' | 'gradedLevels'
    | 'lastPx' | 'statuses' | 'referenceVenue' | 'pace' | 'lanes' | 'ladder' | 'sweeps' | 'absorbs' | 'hits' | 'tapeItems'>,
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
      set({ sweeps: newest([...state.sweeps, ...items], CAPS.sweeps), tapeItems: addTape(items.map(s => ({ kind: 'sweep', ...s }))) });
    },
    pushHits(items: Hit[]) {
      if (!items.length) return;
      set({ hits: newest([...state.hits, ...items], CAPS.hits), tapeItems: addTape(items.map(h => ({ kind: 'hit', ...h }))) });
    },
    /** Upserts by (venue, side, px, t): a re-emit replaces the earlier item and updates its tape entry in place. */
    pushAbsorbs(items: Absorb[]) {
      if (!items.length) return;
      const absorbs = [...state.absorbs];
      let tape = [...state.tapeItems];
      const fresh: TapeItem[] = [];
      for (const item of items) {
        const at = absorbs.findIndex(a => cohort(a) === cohort(item));
        if (at >= 0) absorbs[at] = item; else absorbs.push(item);
        const note: TapeItem = { kind: 'absorb', ...item };
        const spot = tape.findIndex(n => n.kind === 'absorb' && cohort(n) === cohort(item));
        if (spot >= 0) tape[spot] = note; else fresh.push(note);
      }
      set({ absorbs: newest(absorbs, CAPS.absorbs), tapeItems: addTape(fresh, tape) });
    },
    pushTape(items: Trade[]) {
      if (items.length) set({ tapeItems: addTape(items.map(t => ({ kind: 'print', ...t }))) });
    },
  };

  /** Merge into the tape, newest first by `t` (stable), keeping 400. */
  function addTape(items: TapeItem[], base = state.tapeItems): TapeItem[] {
    if (!items.length) return base;
    return [...items, ...base].sort((a, b) => b.t - a.t).slice(0, CAPS.tapeItems);
  }
  return store;
}

export type Store = ReturnType<typeof createStore>;
