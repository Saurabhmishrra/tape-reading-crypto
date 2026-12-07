// Manual timing script, not a test. Run from web/: npx vite-node scripts/bench-ladder.ts
// (outside tsconfig's include, so tsc and vitest never pick it up).
import { VenueBook } from '../src/book/venueBook';
import { ladderBins } from '../src/engine/ladder';
import { binFor } from '../src/book/grid';
import { VENUES } from '../src/config';
import type { VenueId } from '../src/types';

const MID = 100_000, LEVELS = 1000, BOOKS = 11, DELTAS = 10_000;

/** The ladder body from before orders were added: the cost to beat. */
function ladderNoOrders(books: VenueBook[], mid: number) {
  const bin = binFor('BTC'), p0 = Math.floor(mid / bin) * bin - 40 * bin;
  const bids = new Array<number>(81).fill(0), asks = new Array<number>(81).fill(0);
  for (const book of books) {
    if (!book.ready) continue;
    for (const [side, cells] of [['bid', bids], ['ask', asks]] as const) {
      for (const [px, size] of book.levels(side)) {
        const i = Math.floor((px - p0) / bin);
        if (i >= 0 && i < 81) cells[i]! += px * size;
      }
    }
  }
  return { p0, bin, bids, asks };
}

// Non-binance venues so a snapshot links the book; no Hyperliquid, which only ever sends snapshots. Each book keeps its own sequence counter (see `next`), which
// satisfies every listed venue's continuity rule in src/book/sync.ts: OKX and Deribit chain prevSeq on the last seq,
// Bybit spot steps by exactly one, the rest need a rising seq.
const ids = VENUES.map(v => v.id).filter(id => !id.startsWith('binance_') && id !== 'hyperliquid_perp').slice(0, BOOKS) as VenueId[];
while (ids.length < BOOKS) ids.push(ids[ids.length % 3]!);

let seed = 42;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

const seqs = new Map<VenueBook, number>();
/** Next delta message for a book: seq = last + 1, prevSeq = last, firstSeq = seq. */
function next(b: VenueBook, bids: [number, number][], asks: [number, number][], t: number) {
  const last = seqs.get(b) ?? 1, seq = last + 1;
  seqs.set(b, seq);
  return { kind: 'delta', venue: b.venue, coin: 'BTC', t, seq, prevSeq: last, firstSeq: seq, bids, asks } as never;
}

// The first OKX book carries only 100 native levels per side (50 away) and a full-book supplement reaching 500 away
// in 0.1 steps, so about 1,000 supplement levels per side fall inside the ladder's detail window, as on the live book.
const OKX_NATIVE = 100, SUPP_LEVELS = 4500;

function build(guess: boolean) {
  seed = 42;
  seqs.clear();
  let okxDone = false;
  return ids.map(venue => {
    const b = new VenueBook(venue, { guess });
    const withSupplement = venue === 'okx_perp' && !okxDone;
    if (withSupplement) okxDone = true;
    const n = withSupplement ? OKX_NATIVE : LEVELS;
    const bids: [number, number][] = [], asks: [number, number][] = [];
    for (let k = 0; k < n; k++) {
      bids.push([MID - 0.5 - k * 0.5, 0.1 + rnd()]);
      asks.push([MID + 0.5 + k * 0.5, 0.1 + rnd()]);
    }
    b.apply({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1, bids, asks } as never);
    seqs.set(b, 1);
    if (withSupplement) {
      const sb: [number, number][] = [], sa: [number, number][] = [];
      for (let k = 0; k < SUPP_LEVELS; k++) {
        sb.push([MID - 0.5 - (n - 1) * 0.5 - 0.1 - k * 0.1, 0.1 + rnd()]);
        sa.push([MID + 0.5 + (n - 1) * 0.5 + 0.1 + k * 0.1, 0.1 + rnd()]);
      }
      b.extend({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1, bids: sb, asks: sa } as never);
    }
    return b;
  });
}

/** Real deltas through the books, untimed here: the ladder is then timed on books that have taken updates. */
function warm(books: VenueBook[], count: number) {
  for (let d = 0; d < count; d++) applyDelta(books, d, 2 + d);
}

function applyDelta(books: VenueBook[], d: number, t: number) {
  const b = books[d % books.length]!;
  const k = Math.floor(rnd() * 400), up = rnd() < 0.5;
  const px = up ? MID + 0.5 + k * 0.5 : MID - 0.5 - k * 0.5;
  const size = rnd() < 0.2 ? 0 : 0.1 + rnd();
  const verdict = b.apply(next(b, up ? [] : [[px, size]], up ? [[px, size]] : [], t));
  if (verdict !== 'ok') throw new Error(`bench delta on ${b.venue} gave ${verdict}`);
}

function deltas(books: VenueBook[]) {
  seed = 7;
  const t0 = performance.now();
  for (let d = 0; d < DELTAS; d++) applyDelta(books, d, 2 + d);
  return performance.now() - t0;
}

function time(fn: () => void, reps: number) {
  for (let i = 0; i < 20; i++) fn();
  const runs: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) fn();
    runs.push((performance.now() - t0) / reps);
  }
  return Math.min(...runs);
}

const on = build(true);
seed = 11;
warm(on, 5_000);
const okx = on.find(b => b.venue === 'okx_perp')!;
console.log(`warm books: ${on.length} (okx supplement ${okx.coverage().bid} to ${okx.coverage().ask}), all ready: ${on.every(b => b.ready)}`);
const base = time(() => { ladderNoOrders(on, MID); }, 100);
const full = time(() => { ladderBins(on, 'BTC', MID); }, 100);
console.log(`ladder without orders ${base.toFixed(3)} ms, with orders ${full.toFixed(3)} ms, ratio ${(full / base).toFixed(2)}x (target < 1.5x)`);

// Deltas: best of 5 fresh builds each, guess off against on.
const best = (guess: boolean) => Math.min(...[0, 1, 2, 3, 4].map(() => deltas(build(guess))));
const dOff = best(false), dOn = best(true);
console.log(`${DELTAS} deltas guess off ${dOff.toFixed(1)} ms, on ${dOn.toFixed(1)} ms, ratio ${(dOn / dOff).toFixed(2)}x (target < 1.1x)`);
