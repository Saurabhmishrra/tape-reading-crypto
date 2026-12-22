import { VENUES } from '../config';
import { recent } from '../engine/freshness';
import type { DerivativeContext } from '../research/types';
import type { Coin, VenueId } from '../types';
import type { MarketEntry } from './markets';

export const OI_SAMPLE_MS = 60_000;
export const OI_CHANGE_MS = 5 * OI_SAMPLE_MS;
const HISTORY_MS = 8 * 60 * OI_SAMPLE_MS;
const CONTEXT_MAX_AGE_MS = 180_000;

const PERPS = VENUES.filter(({ kind }) => kind === 'perp');

type Basket = Record<string, [quantity: number, mark: number]>;
export interface OiPoint { t: number; usd: number; legs?: Basket }

function validBasket(raw: unknown, expected: string[], usd: number): raw is Basket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !expected.length ||
      Object.keys(raw).length !== expected.length) return false;
  let total = 0;
  for (const id of expected) {
    const leg = (raw as Basket)[id];
    if (!Array.isArray(leg) || leg.length !== 2 || !leg.every(Number.isFinite) || leg[0] < 0 || leg[1] <= 0) return false;
    total += leg[0] * leg[1];
  }
  return Math.abs(total - usd) <= 0.51;
}

export function oiSplit(before: OiPoint, after: OiPoint) {
  const ids = Object.keys(before.legs ?? {});
  if (!validBasket(before.legs, ids, before.usd) || !validBasket(after.legs, ids, after.usd)) return null;
  let quantity = 0, price = 0;
  for (const id of ids) {
    const [q0, p0] = before.legs[id]!, [q1, p1] = after.legs[id]!;
    quantity += (q1 - q0) * p0;
    price += q1 * (p1 - p0);
  }
  return { quantity, price };
}
export interface PositioningData {
  venues: number;
  missing: string[];
  latest: OiPoint | null;
  history: OiPoint[];
}

function readHistory(key: string, now: number): OiPoint[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter(p => Number.isSafeInteger(p?.t) && p.t % OI_SAMPLE_MS === 0
      && p.t >= now - HISTORY_MS && p.t <= now && Number.isFinite(p.usd) && p.usd >= 0);
  } catch { return []; }
}

/** USD notional is base OI times the venue mark after contract and token-lot normalization. */
export class OiHistory {
  private readonly perps: typeof PERPS;
  private readonly inverse: boolean;
  private readonly key: string;
  private readonly contracts: string;
  private readonly points: Map<number, OiPoint>;
  private lastMinute: number | undefined;
  private sharedMinute: number | undefined;
  private latest: OiPoint | null = null;
  private missing: string[];

  constructor(coin: Coin, market?: MarketEntry, now = Date.now()) {
    this.inverse = !market?.feeds.deribit_perp?.linear;
    this.perps = PERPS.filter(({ id }) => !market || market.feeds[id]);
    const contracts = this.perps.map(({ id }) => `${id}:${market?.feeds[id]?.wire ?? coin}`);
    this.contracts = [...contracts].sort().join(',');
    const saved = `${coin}:${contracts.join(',')}`;
    this.key = `tape:oi:v2:${saved}`;
    // v1 counted both sides of Hyperliquid. Joining it to current readings would draw a false drop.
    try { localStorage.removeItem(`tape:oi:v1:${saved}`); } catch { /* Storage is unavailable. */ }
    this.points = new Map(readHistory(this.key, now).map(p => [p.t, p]));
    this.missing = this.perps.map(v => v.label);
  }

  observe(contexts: DerivativeContext[], now = Date.now()): void {
    const latest = new Map<VenueId, DerivativeContext>();
    for (const c of contexts) {
      if (recent(c.at, now, CONTEXT_MAX_AGE_MS) && (c.exchange === null || recent(c.exchange, now, CONTEXT_MAX_AGE_MS)) &&
          Number.isFinite(c.oiBase) && c.oiBase >= 0 && Number.isFinite(c.mark) && c.mark > 0 &&
          Number.isFinite(c.oiBase * c.mark) && c.at >= (latest.get(c.venue)?.at ?? 0)) latest.set(c.venue, c);
    }

    const legs: Basket = {};
    let usd = 0;
    this.missing = this.perps.flatMap(({ id, label }) => {
      const c = latest.get(id);
      if (!c) return [label];
      usd += c.oiBase * c.mark;
      legs[id] = id === 'deribit_perp' && this.inverse ? [c.oiBase * c.mark, 1] : [c.oiBase, c.mark];
      return [];
    });
    this.latest = this.missing.length < this.perps.length ? { t: now, usd, ...(this.missing.length ? {} : { legs }) } : null;

    const minute = Math.floor(now / OI_SAMPLE_MS) * OI_SAMPLE_MS;
    if (minute !== this.lastMinute) {
      this.lastMinute = minute;
      for (const t of this.points.keys()) if (t < now - HISTORY_MS) this.points.delete(t);
    }
    if (!this.latest || this.missing.length || (this.points.has(minute) && this.sharedMinute !== minute)) return;
    this.sharedMinute = undefined;
    this.points.set(minute, { t: minute, usd, legs });
    // Merge earlier minutes observed in another tab before saving this market's history.
    for (const p of readHistory(this.key, now)) if (!this.points.has(p.t)) this.points.set(p.t, p);
    try { localStorage.setItem(this.key, JSON.stringify(this.history())); } catch { /* History remains available in this tab. */ }
  }

  mergeShared(raw: unknown, coin: Coin, now = Date.now()): void {
    const data = raw as { version?: unknown; coin?: unknown; contracts?: unknown; points?: unknown; components?: Record<string, unknown> } | null;
    if (!data || data.version !== 2 || data.coin !== coin || data.contracts !== this.contracts ||
        !Array.isArray(data.points) || data.points.length > HISTORY_MS / OI_SAMPLE_MS + 1) return;
    // Preserve the first full local observation for a minute in which this browser was watching.
    for (const row of data.points) {
      if (!Array.isArray(row) || row.length !== 2) continue;
      const [t, usd] = row;
      if (!Number.isSafeInteger(t) || t % OI_SAMPLE_MS !== 0 || t < now - HISTORY_MS || t > now ||
          !Number.isFinite(usd) || usd <= 0 || this.points.has(t)) continue;
      const legs = data.components?.[t];
      this.points.set(t, validBasket(legs, this.perps.map(v => v.id), usd) ? { t, usd, legs } : { t, usd });
      if (t === Math.floor(now / OI_SAMPLE_MS) * OI_SAMPLE_MS) this.sharedMinute = t;
    }
  }

  private history(): OiPoint[] {
    return [...this.points.values()].sort((a, b) => a.t - b.t);
  }

  completeTotal(): OiPoint | null {
    return this.missing.length ? null : this.latest;
  }

  view(): PositioningData {
    return { venues: this.perps.length, missing: this.missing, latest: this.latest, history: this.history() };
  }
}
