// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { VENUES } from '../src/config';
import { createStore } from '../src/app/state';
import type { VenueQuality } from '../src/quality/metrics';
import type { RemoteData } from '../src/data/remote';
import { mountVenues } from '../src/ui/venues';

const quality = (venue: VenueQuality['venue']): VenueQuality => ({
  venue, spreadBps: 0.5, depth: { b10: 1, a10: 1, b50: 2, a50: 2, b100: 3, a100: 3 },
  partial: { b10: false, a10: false, b50: false, a50: false, b100: false, a100: false },
  cost1mBuyBps: 1, cost1mSellBps: 1, volShare1h: 0.1,
});
const remoteWith = (share: number | null): RemoteData => ({
  levels: { version: 1, generated_ms: Date.now(), snapshot_ms: Date.now(), coins: {
    BTC: { price: 1, coverage: share === null ? undefined : { map_usd: 1, oi_usd: 2, share }, levels: [] },
    ETH: { price: 1, coverage: undefined, levels: [] },
  } } as unknown as RemoteData['levels'],
  scorecard: null, meta: null, state: 'ok',
});

describe('Venues panel', () => {
  it('has a quote column and lists all 12 venues in lane order, even before data arrives', () => {
    const panel = document.createElement('div');
    const venues = mountVenues(panel, createStore('BTC'));
    const heads = [...panel.querySelectorAll('th')].map(th => th.textContent);
    expect(heads.slice(0, 2)).toEqual(['Venue', 'Quote']);
    venues.setRows([quality('coinbase_spot'), quality('binance_perp')]); // out of order on purpose
    const rows = [...panel.querySelectorAll('tbody tr')] as HTMLTableRowElement[];
    expect(rows).toHaveLength(12);
    expect(rows.map(r => r.cells[0]!.textContent)).toEqual(VENUES.map(v => v.label));
    expect(rows.map(r => r.cells[1]!.textContent)).toEqual(VENUES.map(v => v.quote));
    expect(rows[0]!.cells[2]!.textContent).toBe('0.50');
    expect(rows[1]!.cells[2]!.textContent).toBe('—');
  });

  it('marks USD venues and says they are drawn at their own prices', () => {
    const panel = document.createElement('div');
    mountVenues(panel, createStore('BTC')).setRows([]);
    const usd = ([...panel.querySelectorAll('tbody tr')] as HTMLTableRowElement[]).filter(r => r.cells[1]!.textContent === 'USD');
    expect(usd.map(r => r.cells[0]!.textContent)).toEqual(['Deribit perp', 'Coinbase', 'Kraken', 'Bitfinex']);
    expect(panel.textContent).toContain('drawn at their own prices');
  });

  it('shows the Hyperliquid open-interest coverage under the table, and hides it when absent', () => {
    const store = createStore('BTC');
    const panel = document.createElement('div');
    mountVenues(panel, store);
    const line = () => panel.querySelector<HTMLElement>('.venue-coverage')!;
    expect(line().hidden).toBe(true);
    store.set({ remote: remoteWith(0.73) });
    expect(line().hidden).toBe(false);
    expect(line().textContent).toBe('Map covers 73% of Hyperliquid BTC open interest');
    expect(panel.querySelector('table')!.compareDocumentPosition(line()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const stale = remoteWith(0.73);
    stale.levels!.snapshot_ms -= 16 * 60_000;
    store.set({ remote: stale });
    expect(line().hidden).toBe(true);
    store.set({ remote: remoteWith(null) });
    expect(line().hidden).toBe(true);
    store.set({ remote: remoteWith(0.5) });
    store.setCoin('ETH');
    expect(line().hidden).toBe(true);
  });
});
