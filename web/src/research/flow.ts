import { VENUES } from '../config';
import type { Order } from '../feeds/types';
import type { Trade, VenueId } from '../types';

const MINUTE = 60_000;
const MAX_CELLS = 120;

interface BookChanges { bidAdded: number; bidRemoved: number; askAdded: number; askRemoved: number }
interface FlowBucket extends BookChanges { start: number; buy: number; sell: number }
const emptyTotals = () => ({ buy: 0, sell: 0, bidAdded: 0, bidRemoved: 0, askAdded: 0, askRemoved: 0 });
export interface FootprintCell { price: number; buy: number; sell: number; prints: number }
export interface FlowRow extends BookChanges {
  venue: VenueId;
  buy: number;
  sell: number;
  cumulative: number;
  mid: number | null;
  basis: number | null;
  footprint: FootprintCell[];
}

interface VenueFlow {
  buckets: FlowBucket[];
  cumulative: number;
  footprint: Map<number, FootprintCell>;
  footprintMinute: number;
  mid: number | null;
}

export class VenueFlowTracker {
  private flows = new Map<VenueId, VenueFlow>();

  private state(venue: VenueId): VenueFlow {
    const flow = this.flows.get(venue) ?? { buckets: [], cumulative: 0, footprint: new Map(),
      footprintMinute: 0, mid: null };
    this.flows.set(venue, flow);
    return flow;
  }

  private bucket(flow: VenueFlow, now: number) {
    const start = Math.floor(now / 1000) * 1000;
    let bucket = flow.buckets.at(-1);
    if (bucket?.start !== start) {
      bucket = { start, ...emptyTotals() };
      flow.buckets.push(bucket);
    }
    while (flow.buckets.length > 61) flow.buckets.shift();
    return bucket;
  }

  trade(trade: Trade, now: number, live = true) {
    const flow = this.state(trade.venue), bucket = this.bucket(flow, now);
    bucket[trade.side] += trade.usd;
    flow.cumulative += trade.side === 'buy' ? trade.usd : -trade.usd;
    if (!flow.mid || !live) return;
    const minute = Math.floor(now / MINUTE), price = trade.px;
    if (flow.footprintMinute !== minute) {
      flow.footprint.clear();
      flow.footprintMinute = minute;
    }
    const cell = flow.footprint.get(price) ?? { price, buy: 0, sell: 0, prints: 0 };
    cell[trade.side] += trade.usd;
    cell.prints++;
    flow.footprint.set(price, cell);
    if (flow.footprint.size > MAX_CELLS) {
      const smallest = [...flow.footprint.values()].reduce((a, b) => a.buy + a.sell < b.buy + b.sell ? a : b);
      flow.footprint.delete(smallest.price);
    }
  }

  book(venue: VenueId, mid: number, now: number, previous: [Order[], Order[]] | null, next: [Order[], Order[]]) {
    const flow = this.state(venue);
    flow.mid = mid;
    if (!previous) return;
    const bucket = this.bucket(flow, now);
    for (const [index, side] of next.entries()) {
      const added = index === 0 ? 'bidAdded' : 'askAdded';
      const removed = index === 0 ? 'bidRemoved' : 'askRemoved';
      const before = new Map(previous[index]);
      for (const [px, size] of side) {
        const prior = before.get(px) ?? 0;
        // Only count prices inside the region covered by both top-of-book views.
        const edge = previous[index]?.at(-1)?.[0];
        if (edge !== undefined && (index === 0 ? px >= edge : px <= edge)) {
          bucket[added] += px * Math.max(0, size - prior);
          bucket[removed] += px * Math.max(0, prior - size);
        }
        before.delete(px);
      }
      const edge = side.at(-1)?.[0];
      if (edge === undefined) continue;
      for (const [px, size] of before) {
        if (index === 0 ? px >= edge : px <= edge) bucket[removed] += px * size;
      }
    }
  }

  clear(venue: VenueId) {
    const flow = this.flows.get(venue);
    if (flow) flow.mid = null;
  }

  rows(now: number, reference: number | null): FlowRow[] {
    return VENUES.map(({ id }) => {
      const flow = this.flows.get(id);
      const totals = emptyTotals();
      for (const b of flow?.buckets ?? []) {
        if (now - b.start >= MINUTE) continue;
        totals.buy += b.buy;
        totals.sell += b.sell;
        totals.bidAdded += b.bidAdded;
        totals.bidRemoved += b.bidRemoved;
        totals.askAdded += b.askAdded;
        totals.askRemoved += b.askRemoved;
      }
      const mid = flow?.mid;
      return { venue: id, ...totals, mid: mid ?? null, cumulative: flow?.cumulative ?? 0,
        basis: mid && reference ? 10_000 * (mid / reference - 1) : null,
        footprint: flow?.footprintMinute === Math.floor(now / MINUTE)
          ? [...flow.footprint.values()].sort((a, b) => b.price - a.price) : [] };
    });
  }
}
