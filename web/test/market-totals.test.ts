// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createStore } from '../src/app/state';
import { readMarketTotals, type MarketCatalog } from '../src/data/markets';
import { OiHistory } from '../src/data/positioning';
import { coverageText } from '../src/data/behaviour';
import { mountTopbar } from '../src/ui/topbar';
import type { DerivativeContext } from '../src/research/types';

const now = Math.floor(Date.now() / 60_000) * 60_000;
const catalog: MarketCatalog = {
  generated_ms: now - 20 * 60_000,
  markets: ['BTC', 'ETH'].map(coin => ({
    coin, price: 10, oi_usd: 123e6, oi: { binance_perp: 123e6 },
    feeds: { binance_perp: { wire: coin, units: 1, scale: 1, linear: true } },
  })),
};
const snapshot = { version: 1, totals: {
  BTC: ['binance_perp:BTC', now, 13.333e9],
  ETH: ['binance_perp:ETH', now, 7.987e9],
} };

describe('current selector totals', () => {
  it('accepts only complete, recent readings for matching contracts', () => {
    for (const row of [['binance_perp:ETH', now, 2], ['binance_perp:BTC', now + 60_000, 2],
      ['binance_perp:BTC', now - 240_000, 2], ['binance_perp:BTC', now, Infinity]]) {
      expect(readMarketTotals({ version: 1, totals: { BTC: row } }, catalog, now).size).toBe(0);
    }
  });
  it('keeps live OI ahead of slower updates and clears it on market changes', () => {
    const store = createStore('BTC');
    const bar = mountTopbar(store);
    const menu = bar.el.querySelector('select')!;
    const text = () => menu.options[menu.selectedIndex]!.textContent;
    bar.setTotals(snapshot);
    bar.setMarkets(catalog);
    expect(text()).toBe('BTC · $13.333B OI');
    bar.setLiveTotal('BTC', { t: now, usd: 13.345e9 });
    bar.setTotals(snapshot);
    expect(text()).toBe('BTC · $13.345B OI');
    expect(menu.title).toContain('Live chart');
    store.setCoin('ETH');
    bar.setLiveTotal('BTC', { t: now, usd: 99e9 });
    expect(text()).toBe('ETH · $7.987B OI');
    bar.setLiveTotal('ETH', { t: now, usd: 8.011e9 });
    bar.setLiveTotal('ETH', null);
    expect(text()).toBe('ETH · $7.987B OI');
    expect(menu.title).toContain('Minute history');
    bar.tick(now + 181_000, null);
    expect(text()).toBe('ETH · OI stale');
  });
  it('never promotes a partial chart total to the selector', () => {
    const history = new OiHistory('BTC');
    history.observe([{ venue: 'binance_perp', at: now, exchange: null, oiBase: 55, mark: 9 } as DerivativeContext], now);
    expect(history.view().latest?.usd).toBe(495);
    expect(history.completeTotal()).toBeNull();
  });
  it('keeps the holder denominator separate from position value', () => {
    const text = coverageText({ holders: 100, checked: 4, oldest_ms: 60_000, notional_share: .68 });
    expect(text).toContain('4/100 holders');
    expect(text).toContain('68.0% of tracked position value');
  });
});
