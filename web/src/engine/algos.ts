import { decode, type Wire } from '../feeds/types';
import type { Coin } from '../types';

/** One Hyperliquid fill. `side` is the taker's side; `blank` marks fills of exchange-placed orders (native TWAP slices, liquidations). */
export interface HlFill { t: number; side: 'buy' | 'sell'; px: number; usd: number; taker: string; maker: string; blank: boolean; hash: string }
export type AlgoKind = 'twap' | 'slicing' | 'chase';
export interface Algo {
  id: string;
  kind: AlgoKind; wallet: string; side: 'buy' | 'sell';
  start: number; last: number; t: number;
  count: number;
  usd: number; avgPx: number; firstPx: number; lastPx: number;
  everyMs: number | null;
  live: boolean;
}

export const ALGO_USD = (coin: Coin) => coin === 'BTC' ? 50_000 : coin === 'ETH' ? 25_000 : 10_000;

export const TWAP_SLICE_MS = 1_000;
export const TWAP_MIN_SLICES = 3;
export const TWAP_GAP_MIN_MS = 25_000;
export const TWAP_GAP_MAX_MS = 35_000;
export const TWAP_END_MS = 95_000;
export const SLICING_MIN_ORDERS = 5;
export const SLICING_END_MS = 180_000;
export const CHASE_MIN_FILLS = 5;
export const CHASE_MIN_PRICES = 3;
export const CHASE_MIN_MOVE = 0.0003;
export const CHASE_END_MS = 180_000;
export const MAX_RUNS = 5_000;

const BLANK = /^0x0*$/;

/** Parses one Hyperliquid ws message into fills of `wire`; anything malformed is skipped. */
export function hlFills(raw: string | Wire, wire: string, units = 1): HlFill[] {
  const msg = typeof raw === 'string' ? decode(raw) : raw;
  if (!msg || msg.channel !== 'trades' || !Array.isArray(msg.data)) return [];
  const out: HlFill[] = [];
  for (const d of msg.data) {
    if (!d || d.coin !== wire || (d.side !== 'B' && d.side !== 'A')) continue;
    const rawPx = Number(d.px), sz = Number(d.sz), t = Number(d.time);
    if (!(rawPx > 0) || !(sz > 0) || !(t > 0) || !isFinite(rawPx * sz) || !isFinite(t)) continue;
    const u = d.users;
    if (!Array.isArray(u) || u.length !== 2 || typeof u[0] !== 'string' || typeof u[1] !== 'string') continue;
    if (typeof d.hash !== 'string') continue;
    const buy = d.side === 'B';
    out.push({
      t, side: buy ? 'buy' : 'sell', px: rawPx / (units > 0 ? units : 1), usd: rawPx * sz,
      taker: buy ? u[0] : u[1], maker: buy ? u[1] : u[0], blank: BLANK.test(d.hash), hash: d.hash,
    });
  }
  return out;
}

type Side = 'buy' | 'sell';
const opp = (s: Side): Side => s === 'buy' ? 'sell' : 'buy';

interface Run {
  kind: AlgoKind; wallet: string; side: Side;
  start: number; last: number;
  /** Time of the last new slice (twap) or new order (slicing); the run's idle clock. */
  active: number;
  count: number; usd: number; pxUsd: number; firstPx: number; lastPx: number;
  qualified: boolean;
  emitted: number; // count at the last emit, -1 before the first
  // twap
  sliceStart: number; gaps: number[];
  // slicing
  hashes: Set<string> | null;
  // chase
  prices: Set<number> | null;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Spots Hyperliquid TWAPs, hand/bot-sliced orders and limit chases from the public trades feed. */
export class AlgoWatch {
  private coin: Coin;
  private runs: Record<AlgoKind, Map<string, Run>> = { twap: new Map(), slicing: new Map(), chase: new Map() };
  private ended: Algo[] = [];

  constructor(coin: Coin) { this.coin = coin; }

  reset(coin: Coin) {
    this.coin = coin;
    for (const k of Object.keys(this.runs) as AlgoKind[]) this.runs[k].clear();
    this.ended = [];
  }

  add(fills: HlFill[]) {
    for (const f of fills) {
      if (f.taker === f.maker) continue;
      if (f.blank) this.twap(f);
      else this.slicing(f);
      this.chase(f);
    }
  }

  private key(wallet: string, side: Side) { return `${wallet}|${side}`; }

  private fresh(kind: AlgoKind, wallet: string, side: Side, f: HlFill): Run {
    return {
      kind, wallet, side, start: f.t, last: f.t, active: f.t, count: 0, usd: 0, pxUsd: 0, firstPx: f.px, lastPx: f.px,
      qualified: false, emitted: -1, sliceStart: f.t, gaps: [],
      hashes: kind === 'slicing' ? new Set() : null, prices: kind === 'chase' ? new Set() : null,
    };
  }

  private touch(kind: AlgoKind, key: string, run: Run) {
    const m = this.runs[kind];
    m.delete(key); m.set(key, run);
    while (m.size > MAX_RUNS) m.delete(m.keys().next().value as string);
  }

  /** Ends a run: a run already shown gets one final `live: false` emit; others vanish silently. */
  private drop(kind: AlgoKind, key: string, run: Run) {
    this.runs[kind].delete(key);
    if (run.emitted >= 0) this.ended.push(this.out(run, false));
  }

  private accumulate(run: Run, f: HlFill) {
    run.last = Math.max(run.last, f.t);
    run.usd += f.usd; run.pxUsd += f.px * f.usd; run.lastPx = f.px;
  }

  private twap(f: HlFill) {
    const key = this.key(f.taker, f.side), m = this.runs.twap;
    let run = m.get(key);
    if (run && f.t - run.active > TWAP_END_MS) { this.drop('twap', key, run); run = undefined; }
    if (!run) { run = this.fresh('twap', f.taker, f.side, f); run.count = 1; }
    else if (f.t - run.sliceStart > TWAP_SLICE_MS) {
      run.gaps.push(f.t - run.sliceStart);
      run.sliceStart = run.active = f.t; run.count++;
    }
    this.accumulate(run, f);
    this.touch('twap', key, run);
  }

  private slicing(f: HlFill) {
    const m = this.runs.slicing;
    const key = this.key(f.taker, f.side), other = this.key(f.taker, opp(f.side));
    const o = m.get(other);
    if (o) {
      this.drop('slicing', other, o);
      const mine = m.get(key);
      if (mine) this.drop('slicing', key, mine);
      return;
    }
    let run = m.get(key);
    if (run && f.t - run.active > SLICING_END_MS) { this.drop('slicing', key, run); run = undefined; }
    if (!run) run = this.fresh('slicing', f.taker, f.side, f);
    if (!run.hashes!.has(f.hash)) { run.hashes!.add(f.hash); run.count++; run.active = f.t; }
    this.accumulate(run, f);
    this.touch('slicing', key, run);
  }

  private chase(f: HlFill) {
    const m = this.runs.chase;
    const makerSide = opp(f.side);
    // The taker's own activity on the side opposite to one of its chases breaks that chase.
    const tk = m.get(this.key(f.taker, opp(f.side)));
    if (tk) this.drop('chase', this.key(f.taker, opp(f.side)), tk);
    const key = this.key(f.maker, makerSide), other = this.key(f.maker, opp(makerSide));
    const o = m.get(other);
    if (o) {
      this.drop('chase', other, o);
      const mine = m.get(key);
      if (mine) this.drop('chase', key, mine);
      return;
    }
    let run = m.get(key);
    if (run && f.t - run.last > CHASE_END_MS) { this.drop('chase', key, run); run = undefined; }
    if (!run) run = this.fresh('chase', f.maker, makerSide, f);
    run.count++; run.prices!.add(f.px); run.active = f.t;
    this.accumulate(run, f);
    this.touch('chase', key, run);
  }

  private out(run: Run, live: boolean): Algo {
    return {
      id: `${run.kind}|${run.wallet}|${run.side}|${run.start}`,
      kind: run.kind, wallet: run.wallet, side: run.side, start: run.start, last: run.last, t: run.last,
      count: run.count, usd: run.usd, avgPx: run.usd > 0 ? run.pxUsd / run.usd : run.lastPx,
      firstPx: run.firstPx, lastPx: run.lastPx,
      everyMs: run.kind === 'twap' && run.gaps.length ? median(run.gaps) : null, live,
    };
  }

  private qualifies(run: Run): boolean {
    if (run.qualified) return true;
    if (run.usd < ALGO_USD(this.coin)) return false;
    let ok = false;
    if (run.kind === 'twap') {
      if (run.count >= TWAP_MIN_SLICES) {
        const g = median(run.gaps);
        ok = g >= TWAP_GAP_MIN_MS && g <= TWAP_GAP_MAX_MS;
      }
    } else if (run.kind === 'slicing') ok = run.count >= SLICING_MIN_ORDERS;
    else if (run.count >= CHASE_MIN_FILLS && run.prices!.size >= CHASE_MIN_PRICES) {
      const move = (run.lastPx - run.firstPx) / run.firstPx;
      ok = (run.side === 'buy' ? move : -move) >= CHASE_MIN_MOVE;
    }
    if (ok) run.qualified = true;
    return ok;
  }

  flush(now: number): Algo[] {
    const out = this.ended;
    this.ended = [];
    const ends: Record<AlgoKind, number> = { twap: TWAP_END_MS, slicing: SLICING_END_MS, chase: CHASE_END_MS };
    for (const kind of Object.keys(this.runs) as AlgoKind[]) {
      for (const [key, run] of this.runs[kind]) {
        const idle = now - (kind === 'chase' ? run.last : run.active);
        if (idle > ends[kind]) {
          this.runs[kind].delete(key);
          if (this.qualifies(run)) out.push(this.out(run, false));
          continue;
        }
        if (this.qualifies(run) && run.emitted !== run.count) {
          run.emitted = run.count;
          out.push(this.out(run, true));
        }
      }
    }
    return out;
  }
}
