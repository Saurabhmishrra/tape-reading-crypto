// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { fmtCoins, fmtDelta, mountOiVenues, OiVenueBook } from '../src/ui/panes/oiVenues';
import type { DerivativeContext } from '../src/research/types';

const T = 1_796_755_800_000;
const ctx = (venue: string, at: number, oiBase: number): DerivativeContext =>
  ({ venue, at, exchange: null, oiBase, mark: 100, funding: 0, intervalHours: null }) as DerivativeContext;

describe('formatting', () => {
  it('OI: 3 significant figures, K/M/B, no trailing zeros', () => {
    expect(fmtCoins(109_234)).toBe('109K');
    expect(fmtCoins(36_080)).toBe('36.1K');
    expect(fmtCoins(31_004)).toBe('31K');
    expect(fmtCoins(16.94)).toBe('16.9');
    expect(fmtCoins(249_400)).toBe('249K');
    expect(fmtCoins(1_234_000)).toBe('1.23M');
    expect(fmtCoins(2.5e9)).toBe('2.5B');
    expect(fmtCoins(999_600)).toBe('1M'); // rounds up into the next tier
    expect(fmtCoins(0)).toBe('0');
  });
  it('Δ: signed with a real minus, same rule, zero plain', () => {
    expect(fmtDelta(26.84)).toBe('+26.8');
    expect(fmtDelta(-33.27)).toBe('−33.3');
    expect(fmtDelta(1234)).toBe('+1.23K');
    expect(fmtDelta(0)).toBe('0');
  });
});

describe('OiVenueBook', () => {
  const names = (t: ReturnType<OiVenueBook['update']>) => t.cells.map(c => c.name);
  it('sorts columns by OI, largest first, missing venues last', () => {
    const t = new OiVenueBook().update('BTC', [ctx('bybit_perp', T, 30), ctx('binance_perp', T, 100), ctx('okx_perp', T, 50)]);
    expect(names(t).slice(0, 3)).toEqual(['Binance', 'OKX', 'Bybit']);
    expect(t.cells.slice(3).every(c => c.oi === null)).toBe(true);
  });
  it('share and total leave out venues with no context', () => {
    const t = new OiVenueBook().update('BTC', [ctx('binance_perp', T, 75), ctx('bybit_perp', T, 25)]);
    expect(t.total).toBe(100);
    expect(t.cells.map(c => c.share)).toEqual([0.75, 0.25, null, null, null, null]);
    expect(t.asOf).toBe(T);
  });
  it('Δ uses the newest sample at least 300 s old and is null before that', () => {
    const b = new OiVenueBook();
    b.update('BTC', [ctx('binance_perp', T, 100)]);
    expect(b.update('BTC', [ctx('binance_perp', T + 200_000, 110)]).cells[0]!.delta).toBeNull();
    b.update('BTC', [ctx('binance_perp', T + 250_000, 120)]);
    const t = b.update('BTC', [ctx('binance_perp', T + 310_000, 130)]); // T is 310 s old; T+200 s is only 110 s old
    expect(t.cells[0]!.delta).toBe(30);
    const t2 = b.update('BTC', [ctx('binance_perp', T + 520_000, 150)]); // T+200 s is now 320 s old: newest at least 300 s old
    expect(t2.cells[0]!.delta).toBe(40);
    expect(t2.totalDelta).toBe(40);
  });
  it('total Δ sums only venues that have one; none gives null', () => {
    const b = new OiVenueBook();
    b.update('BTC', [ctx('binance_perp', T, 100)]);
    const t = b.update('BTC', [ctx('binance_perp', T + 300_000, 90), ctx('bybit_perp', T + 300_000, 50)]);
    expect(t.totalDelta).toBe(-10);
    expect(new OiVenueBook().update('BTC', [ctx('bybit_perp', T, 5)]).totalDelta).toBeNull();
  });
  it('a coin switch resets the samples', () => {
    const b = new OiVenueBook();
    b.update('BTC', [ctx('binance_perp', T, 100)]);
    b.setCoin('ETH');
    expect(b.update('ETH', [ctx('binance_perp', T + 400_000, 5)]).cells[0]!.delta).toBeNull();
  });
});

describe('the table', () => {
  it('renders a real table with scoped headers, coloured Δ and an as-of time', () => {
    const host = document.createElement('div');
    const oi = mountOiVenues(host, { demo: false });
    oi.update('BTC', [ctx('binance_perp', T, 100_000), ctx('bybit_perp', T, 50_000)]);
    oi.update('BTC', [ctx('binance_perp', T + 310_000, 90_000), ctx('bybit_perp', T + 310_000, 60_000)]);
    expect(host.querySelectorAll('th[scope="col"]')).toHaveLength(7);
    expect(host.querySelectorAll('th[scope="row"]')).toHaveLength(3);
    expect(host.textContent).toContain('Open interest by venue · BTC');
    expect(host.textContent).toMatch(/as of \d\d:\d\d/);
    expect(host.querySelector('td.oi-down')!.textContent).toBe('−10K');
    expect(host.querySelector('td.oi-up')!.textContent).toBe('+10K');
  });
  it('demo mode says there is no data', () => {
    const host = document.createElement('div');
    mountOiVenues(host, { demo: true }).update('BTC', [ctx('binance_perp', T, 1)]);
    expect(host.textContent).toContain('No data in demo');
    expect(host.querySelector('table')).toBeNull();
  });
});
