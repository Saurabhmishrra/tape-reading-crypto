import type { Coin } from '../types';
import type { FeedEvent, Order } from './types';

/** One underlying price and quantity convention for both the shared collector and the live chart. */
export function normalizeEvent<T extends FeedEvent>(event: T, coin: Coin, units: number): T {
  if (event.coin === coin && units === 1) return event;
  const normalized = { ...event, coin };
  if (normalized.kind === 'trade' || normalized.kind === 'liquidation') normalized.px /= units;
  else if (units !== 1) {
    const convert = ([price, size]: Order): Order => [price / units, size * units];
    normalized.bids = normalized.bids.map(convert);
    normalized.asks = normalized.asks.map(convert);
    // Count maps are keyed by price, so they move to the converted price with the same expression.
    if (normalized.counts) {
      const rekey = (counts: Map<number, number>) => new Map([...counts].map(([price, n]): [number, number] => [price / units, n]));
      normalized.counts = { bids: rekey(normalized.counts.bids), asks: rekey(normalized.counts.asks) };
    }
  }
  return normalized;
}
