import type { Order } from '../feeds/types';
import { holm, signP } from '../grade/confirmation';
import type { Trade, VenueId } from '../types';

export const HORIZONS = [1, 5, 30] as const;
export const EXECUTION = { notional: 1_000, latencyMs: 250, feeBps: 5, slippageBps: 1, maxWaitMs: 2_500 };
const FEATURE_MS = 3_000;
const SAMPLE_MS = 5_000;
const BLOCK_MS = 6 * 3_600_000;
const MAX_OUTCOME_MS = 30_000 + EXECUTION.latencyMs + 2 * EXECUTION.maxWaitMs;

type Side = Trade['side'];
type Depth = [bids: Order[], asks: Order[]];
type Triple = [number, number, number];

interface Quote {
  at: number;
  exchange: number | null;
  depth: Depth;
  mid: number;
  spread: number;
  liquidity: number;
  imbalance: number;
}

export interface StudySample {
  venue: VenueId;
  at: number;
  end: number;
  side: Side;
  tradeId?: string;
  replenished: boolean;
  refillCount: number;
  refillUsd: number;
  flowUsd: number;
  ofiUsd: number;
  distanceBps: number;
  spreadBps: number;
  volatilityBps: number;
  depthUsd: number;
  printUsd: number;
  exchange: number;
  imbalance: number;
  net: Triple;
  baseline: Triple;
  mid: Triple;
}

type Features = Omit<StudySample, 'end' | 'net' | 'baseline' | 'mid'>;
interface Pending {
  features: Features;
  entry?: { at: number; buy: number; sell: number; mid: number };
  results: { net: number; baseline: number; mid: number }[];
}

interface LevelActivity { hit: number; exchange: number; updates: { at: number; usd: number }[] }
interface VenueState {
  quote?: Quote;
  activity: Map<string, LevelActivity>;
  pending: Pending[];
  lastSample: [control: number, replenished: number];
  updated: number;
  flow: number;
  ofi: number;
  volatility: number;
}

const levelKey = (side: Side, px: number) => side + ':' + px;

function walk(levels: Order[], size: number): number | null {
  let remaining = size, total = 0;
  for (const [px, depth] of levels) {
    const take = Math.min(depth, remaining);
    total += px * take;
    remaining -= take;
    if (remaining <= 1e-10) return total / size;
  }
  return null;
}

function quote(ats: number, exchange: number | null, depth: Depth): Quote | null {
  const bid = depth[0][0], ask = depth[1][0];
  if (!bid || !ask || bid[0] >= ask[0]) return null;
  const mid = (bid[0] + ask[0]) / 2;
  const bidUsd = bid[0] * bid[1], askUsd = ask[0] * ask[1];
  return { at: ats, exchange, depth, mid, spread: 10_000 * (ask[0] - bid[0]) / mid,
    liquidity: depth.flat().reduce((sum, [px, sz]) => sum + px * sz, 0),
    imbalance: (bidUsd - askUsd) / (bidUsd + askUsd) };
}

function ofi(prior: Quote, next: Quote) {
  const [[beforeBid], [beforeAsk]] = prior.depth, [[bid], [ask]] = next.depth;
  if (!bid || !ask || !beforeBid || !beforeAsk) return 0;
  return next.mid * (Number(bid[0] >= beforeBid[0]) * bid[1] - Number(bid[0] <= beforeBid[0]) * beforeBid[1]
    - Number(ask[0] <= beforeAsk[0]) * ask[1] + Number(ask[0] >= beforeAsk[0]) * beforeAsk[1]);
}

export class ReplenishmentStudy {
  private venues = new Map<VenueId, VenueState>();

  constructor(private completed: (sample: StudySample) => void) {}

  private state(venue: VenueId, now: number) {
    const s: VenueState = this.venues.get(venue) ?? { activity: new Map(), pending: [], lastSample: [-Infinity, -Infinity],
      updated: now, flow: 0, ofi: 0, volatility: 0 };
    this.venues.set(venue, s);
    const decay = Math.exp(-Math.max(0, now - s.updated) / FEATURE_MS);
    s.flow *= decay;
    s.ofi *= decay;
    s.volatility *= decay;
    s.updated = now;
    return s;
  }

  reset(venue: VenueId) {
    this.venues.delete(venue);
  }

  book(venue: VenueId, now: number, exchange: number | null, depth: Depth) {
    const next = quote(now, exchange, depth);
    if (!next) { this.reset(venue); return; }
    const s = this.state(venue, now);
    const before = s.quote;
    if (before) {
      s.ofi += ofi(before, next);
      s.volatility += (10_000 * Math.log(next.mid / before.mid)) ** 2;
      for (const [key, activity] of s.activity) {
        activity.updates = activity.updates.filter(u => now - u.at <= FEATURE_MS);
        if (now - activity.hit > FEATURE_MS && !activity.updates.length) s.activity.delete(key);
      }
      const directions = ['sell', 'buy'] as const;
      for (const [i, side] of depth.entries()) {
        const old = new Map(before.depth[i]);
        for (const [px, size] of side) {
          const hit = s.activity.get(levelKey(directions[i]!, px));
          const was = old.get(px);
          if (!hit || now - hit.hit > FEATURE_MS || exchange === null || exchange < hit.exchange || was === undefined) continue;
          // One qualifying add per distinct hit avoids counting a burst of book edits as repeated fills.
          if ((size - was) * px >= Math.max(100, was * px * .05) && (hit.updates.at(-1)?.at ?? -1) < hit.hit) {
            hit.updates.push({ at: now, usd: (size - was) * px });
          }
        }
      }
    }
    s.quote = next;
    if (exchange !== null && now - exchange > EXECUTION.maxWaitMs) return;
    s.pending = s.pending.filter(p => this.advance(p, next));
  }

  trade(trade: Trade, at: number) {
    const s = this.state(trade.venue, at), q = s.quote;
    s.flow += trade.side === 'buy' ? trade.usd : -trade.usd;
    if (!q || at - q.at > 1_500 || q.exchange === null || q.exchange > trade.t || at - q.exchange > 1_500) return;
    const side = trade.side === 'sell' ? 0 : 1;
    const level = q.depth[side][0]?.[0];
    if (trade.px !== level) return;
    const key = levelKey(trade.side, trade.px);
    const activity = s.activity.get(key) ?? { hit: at, exchange: trade.t, updates: [] };
    const updates = activity.updates.filter(u => at - u.at <= FEATURE_MS);
    activity.hit = at;
    activity.exchange = trade.t;
    if (s.activity.size > 500 && !s.activity.has(key)) s.activity.delete(s.activity.keys().next().value!);
    s.activity.set(key, activity);
    const cohort = Number(updates.length >= 2) as 0 | 1;
    if (at - s.lastSample[cohort] < SAMPLE_MS) return;
    s.lastSample[cohort] = at;
    s.pending.push({ features: { venue: trade.venue, at, side: trade.side, tradeId: trade.id, exchange: trade.t, replenished: updates.length >= 2,
      refillCount: updates.length, refillUsd: updates.reduce((sum, u) => sum + u.usd, 0), flowUsd: s.flow,
      ofiUsd: s.ofi, distanceBps: 10_000 * (trade.px / q.mid - 1), spreadBps: q.spread,
      volatilityBps: Math.sqrt(s.volatility), depthUsd: q.liquidity, printUsd: trade.usd, imbalance: q.imbalance },
      results: [] });
  }

  private advance(p: Pending, q: Quote): boolean {
    const origin = p.features.at + EXECUTION.latencyMs;
    if (q.at < origin) return true;
    const due = p.entry ? p.entry.at + HORIZONS[p.results.length]! * 1000 : origin;
    if (q.at < due) return true;
    if (q.at > due + EXECUTION.maxWaitMs) return false;
    if (q.exchange === null || q.exchange < due - 100) return true;
    const size = EXECUTION.notional / (p.entry?.mid ?? q.mid);
    const buy = walk(q.depth[1], size), sell = walk(q.depth[0], size);
    if (!buy || !sell) return true;
    if (!p.entry) { p.entry = { at: q.at, buy, sell, mid: q.mid }; return true; }
    const long = 10_000 * (sell / p.entry.buy - 1), short = 10_000 * (1 - buy / p.entry.sell);
    const cost = 2 * (EXECUTION.feeBps + EXECUTION.slippageBps);
    const absorption = p.features.side === 'sell';
    p.results.push({ net: (absorption ? long : short) - cost,
      baseline: (p.features.imbalance >= 0 ? long : short) - cost,
      mid: (absorption ? 1 : -1) * 10_000 * (q.mid / p.entry.mid - 1) });
    if (p.results.length < HORIZONS.length) return true;
    this.completed({ ...p.features, end: q.at, net: p.results.map(r => r.net) as Triple,
      baseline: p.results.map(r => r.baseline) as Triple, mid: p.results.map(r => r.mid) as Triple });
    return false;
  }
}

interface Matched { event: StudySample; control: StudySample }

function nearby(a: StudySample, b: StudySample) {
  return a.venue === b.venue && a.side === b.side && Math.floor(a.at / BLOCK_MS) === Math.floor(b.at / BLOCK_MS)
    && Math.abs(a.spreadBps - b.spreadBps) <= 1 && Math.abs(a.distanceBps - b.distanceBps) <= 1
    && Math.abs(a.volatilityBps - b.volatilityBps) <= Math.max(1, a.volatilityBps)
    && Math.max(a.depthUsd, b.depthUsd) <= 2 * Math.min(a.depthUsd, b.depthUsd)
    && Math.max(a.printUsd, b.printUsd) <= 4 * Math.min(a.printUsd, b.printUsd);
}

function match(samples: StudySample[]) {
  const groups = new Map<string, StudySample[]>();
  const pairs: Matched[] = [];
  const sorted = samples.slice().sort((a, b) => a.at - b.at);
  for (const sample of sorted) {
    if (Math.floor(sample.at / BLOCK_MS) !== Math.floor((sample.at + MAX_OUTCOME_MS) / BLOCK_MS)) continue;
    const key = sample.venue + ':' + sample.side;
    const controls = groups.get(key) ?? [];
    groups.set(key, controls);
    while (controls.length && sample.at - controls[0]!.at > 600_000) controls.shift();
    if (!sample.replenished) { controls.push(sample); continue; }
    // Match against earlier non-replenishing hits with the same venue, side and market regime.
    let i = controls.length - 1;
    while (i >= 0 && !(controls[i]!.at + MAX_OUTCOME_MS < sample.at && nearby(sample, controls[i]!))) i--;
    if (i < 0) continue;
    pairs.push({ event: sample, control: controls[i]! });
    controls.splice(i, 1);
  }
  // Treat the full control-to-event interval as occupied to eliminate overlapping outcomes across venues.
  let end = -Infinity;
  return pairs.sort((a, b) => a.event.at - b.event.at).filter(p => {
    if (p.control.at <= end) return false;
    end = p.event.at + MAX_OUTCOME_MS;
    return true;
  });
}

export function evaluateReplenishment(samples: StudySample[]) {
  const paired = match(samples);
  const blocks = [...new Set(paired.map(p => Math.floor(p.event.at / BLOCK_MS)))];
  const cut = blocks[Math.floor(.7 * blocks.length)] ?? Infinity;
  const discovery = paired.filter(p => p.event.end < cut * BLOCK_MS);
  const holdout = paired.filter(p => p.control.at >= cut * BLOCK_MS);
  const mean = (values: number[]) => values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
  const tests: number[] = [];
  const results = HORIZONS.map((seconds, i) => {
    const metrics = [
      (p: Matched) => p.event.net[i]! - p.control.net[i]!,
      (p: Matched) => p.event.net[i]! - p.event.baseline[i]!,
      (p: Matched) => p.event.net[i]!,
    ];
    for (const metric of metrics) {
      const totals = new Map<number, number>();
      for (const p of holdout) {
        const b = Math.floor(p.event.at / BLOCK_MS);
        totals.set(b, (totals.get(b) ?? 0) + metric(p));
      }
      tests.push(discovery.length >= 20 && holdout.length >= 20 && totals.size >= 6 && (mean(discovery.map(metric)) ?? 0) > 0
        ? signP([...totals.values()], 1) : 1);
    }
    return { seconds, net: mean(holdout.map(p => p.event.net[i]!)),
      control: mean(holdout.map(p => p.control.net[i]!)), baseline: mean(holdout.map(p => p.event.baseline[i]!)),
      mid: mean(holdout.map(p => p.event.mid[i]!)), status: 'Collecting' };
  });
  const confirmed = holm(tests);
  results.forEach((r, i) => {
    if (holdout.length >= 20 && discovery.length >= 20) r.status = 'Exploratory';
    if ([0, 1, 2].every(test => confirmed.has(i * 3 + test))) r.status = 'Confirmed in held-out blocks';
  });
  return { hits: samples.length, replenished: samples.filter(s => s.replenished).length, discovery: discovery.length,
    holdout: holdout.length, holdoutBlocks: blocks.filter(b => b >= cut).length, results };
}
