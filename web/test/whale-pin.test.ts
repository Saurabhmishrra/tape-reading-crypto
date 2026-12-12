// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/app/state';
import { WHALE_PIN_MS } from '../src/config';
import { MAX_PINNED, WhalePin } from '../src/ui/rail/whalePin';
import type { Trade } from '../src/types';

let seq = 0, clock = 1_800_000_000_000;
const now = () => clock;
const tr = (usd: number, side: 'buy' | 'sell' = 'buy', t = clock, venue: Trade['venue'] = 'binance_perp'): Trade =>
  ({ venue, coin: 'BTC', id: String(seq++), t, px: 90_000, usd, side });
const rows = (pin: WhalePin) => [...pin.el.querySelectorAll<HTMLElement>('.whale-row')];
const sizes = (pin: WhalePin) => rows(pin).map(r => r.querySelector('.sz')!.textContent);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(clock); });
afterEach(() => { vi.useRealTimers(); });

describe('whale pin', () => {
  it('pins a $1M+ print for 15 s from arrival, whatever follows, then lets it go', () => {
    const store = createStore('BTC');
    const pin = new WhalePin(store, now);
    expect(pin.el.hidden).toBe(true);
    store.pushTape([tr(1_400_000, 'sell'), tr(999_999)]);
    expect(pin.el.hidden).toBe(false);
    expect(sizes(pin)).toEqual(['$1.4M']);
    expect(rows(pin)[0]!.className).toContain('sell');
    expect(rows(pin)[0]!.textContent).toContain('Whale sell');
    // A burst of 500 smaller prints does not move it.
    store.pushTape(Array.from({ length: 500 }, () => tr(30_000)));
    expect(sizes(pin)).toEqual(['$1.4M']);
    clock += WHALE_PIN_MS - 1; vi.advanceTimersByTime(WHALE_PIN_MS - 1);
    expect(pin.el.hidden).toBe(false);
    clock += 2; vi.advanceTimersByTime(60);
    expect(pin.el.hidden).toBe(true);
  });

  it('shows the three largest, newest on top, and counts the rest', () => {
    const store = createStore('BTC');
    const pin = new WhalePin(store, now);
    store.pushTape([tr(1_100_000, 'buy', clock - 400), tr(3_000_000, 'sell', clock - 300), tr(1_000_000, 'buy', clock - 200),
      tr(2_000_000, 'buy', clock - 100), tr(1_500_000, 'sell', clock)]);
    expect(rows(pin)).toHaveLength(MAX_PINNED);
    expect(sizes(pin)).toEqual(['$1.5M', '$2.0M', '$3.0M']);
    expect(pin.el.querySelector('.whale-more')!.textContent).toBe('+2 more whale prints in the last 15 s');
  });

  it('does not pin history, stale backfill, or small prints; uses the coin floor; clears on coin change', () => {
    const store = createStore('BTC');
    store.pushTape([tr(5_000_000)]); // already there when the pin starts
    const pin = new WhalePin(store, now);
    expect(pin.el.hidden).toBe(true);
    store.pushTape([tr(2_000_000, 'buy', clock - 120_000)]); // two minutes late
    expect(pin.el.hidden).toBe(true);
    store.setCoin('ETH');
    store.pushTape([{ ...tr(600_000), coin: 'ETH' }]);
    expect(sizes(pin)).toEqual(['$600K']); // ETH floor is $500K
    store.setCoin('BTC');
    expect(pin.el.hidden).toBe(true);
  });
});
