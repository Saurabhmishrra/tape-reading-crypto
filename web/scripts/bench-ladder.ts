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

// Non-binance venues so a snapshot links the book and deltas need no sequence bridging.
const ids = VENUES.map(v => v.id).filter(id => !id.startsWith('binance_')).slice(0, BOOKS) as VenueId[];
while (ids.length < BOOKS) ids.push(ids[ids.length % 3]!);

let seed = 42;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

function build(guess: boolean) {
  seed = 42;
  return ids.map(venue => {
    const b = new VenueBook(venue, { guess });
    const bids: [number, number][] = [], asks: [number, number][] = [];
    for (let k = 0; k < LEVELS; k++) {
      bids.push([MID - 0.5 - k * 0.5, 0.1 + rnd()]);
      asks.push([MID + 0.5 + k * 0.5, 0.1 + rnd()]);
    }
    b.apply({ kind: 'snapshot', venue, coin: 'BTC', t: 1, seq: 1, bids, asks } as never);
    return b;
  });
}

function deltas(books: VenueBook[]) {
  seed = 7;
  const t0 = performance.now();
  for (let d = 0; d < DELTAS; d++) {
    const b = books[d % books.length]!;
    const k = Math.floor(rnd() * 400), up = rnd() < 0.5;
    const px = up ? MID + 0.5 + k * 0.5 : MID - 0.5 - k * 0.5;
    const size = rnd() < 0.2 ? 0 : 0.1 + rnd();
    b.apply({ kind: 'delta', venue: b.venue, coin: 'BTC', t: 2 + d, seq: 2 + d, prevSeq: 1 + d, firstSeq: 2 + d,
      bids: up ? [] : [[px, size]], asks: up ? [[px, size]] : [] } as never);
  }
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

const on = build(true), off = build(false);
const base = time(() => { ladderNoOrders(on, MID); }, 100);
const full = time(() => { ladderBins(on, 'BTC', MID); }, 100);
console.log(`ladder without orders ${base.toFixed(3)} ms, with orders ${full.toFixed(3)} ms, ratio ${(full / base).toFixed(2)}x (target < 1.5x)`);

// Deltas: best of 5 fresh builds each, guess off against on.
const best = (guess: boolean) => Math.min(...[0, 1, 2, 3, 4].map(() => deltas(build(guess))));
const dOff = best(false), dOn = best(true);
console.log(`${DELTAS} deltas guess off ${dOff.toFixed(1)} ms, on ${dOn.toFixed(1)} ms, ratio ${(dOn / dOff).toFixed(2)}x (target < 1.1x)`);
