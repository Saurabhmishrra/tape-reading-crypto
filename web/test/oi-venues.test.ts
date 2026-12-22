// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberMarket } from '../src/data/markets';
import { derivativeSnapshots, hyperliquidContext } from '../src/research/derivatives';
import { fmtCoins, fmtDelta, renderOiTable, mountOiVenues, OiVenueBook } from '../src/ui/panes/oiVenues';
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
  it('Δ uses the newest sample 300-420 s old and is null before that (normal 60 s sampling)', () => {
    const b = new OiVenueBook();
    const at = (s: number, v: number) => b.update('BTC', [ctx('binance_perp', T + s * 1000, v)]);
    for (let s = 0; s < 300; s += 60) expect(at(s, 100 + s / 60).cells[0]!.delta).toBeNull();
    expect(at(300, 110).cells[0]!.delta).toBe(10); // the sample at 0 s is exactly 300 s old
    expect(at(360, 120).cells[0]!.delta).toBe(19); // newest at least 300 s old is the 60 s sample (101)
  });
  it('a base older than 420 s is not used', () => {
    const b = new OiVenueBook();
    b.update('BTC', [ctx('binance_perp', T, 100)]);
    b.update('BTC', [ctx('binance_perp', T + 170_000, 100)]);
    // 0 s is 430 s old (past the 420 s bound) and 170 s only 260 s old (under 300 s): no base, and no gap reset (170 s <= 180 s)
    expect(b.update('BTC', [ctx('binance_perp', T + 430_000, 100)]).cells[0]!.delta).toBeNull();
  });
  it('a 20-minute gap shows "—" and does not count toward the total Δ', () => {
    const b = new OiVenueBook();
    for (let s = 0; s <= 600; s += 60) b.update('BTC', [ctx('binance_perp', T + s * 1000, 100), ctx('bybit_perp', T + s * 1000, 50)]);
    for (let s = 660; s <= 1800; s += 60) b.update('BTC', [ctx('bybit_perp', T + s * 1000, 60)]); // Binance silent
    const t = b.update('BTC', [ctx('binance_perp', T + 1860_000, 500), ctx('bybit_perp', T + 1860_000, 60)]);
    const bin = t.cells.find(c => c.name === 'Binance')!;
    expect(bin.delta).toBeNull();
    expect(t.totalDelta).toBe(0); // only Bybit, flat
    for (let s = 1920; s <= 2160; s += 60) b.update('BTC', [ctx('binance_perp', T + s * 1000, 510), ctx('bybit_perp', T + s * 1000, 60)]);
    expect(b.update('BTC', [ctx('binance_perp', T + 2220_000, 520), ctx('bybit_perp', T + 2220_000, 60)]).cells.find(c => c.name === 'Binance')!.delta).toBe(10); // base: the 1920 s sample, exactly 300 s old
  });
  it('total Δ sums only venues that have one; none gives null', () => {
    const b = new OiVenueBook();
    for (const s of [0, 60, 120, 180, 240]) b.update('BTC', [ctx('binance_perp', T + s * 1000, 100)]);
    const t = b.update('BTC', [ctx('binance_perp', T + 300_000, 90), ctx('bybit_perp', T + 300_000, 50)]);
    expect(t.totalDelta).toBe(-10);
    const host = document.createElement('div');
    renderOiTable(host, t, 'BTC');
    expect(host.querySelector('tbody tr:nth-child(2) td:last-child')?.textContent).toBe('−10 · 1/6');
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
    for (const s of [0, 60, 120, 180, 240]) oi.update('BTC', [ctx('binance_perp', T + s * 1000, 100_000), ctx('bybit_perp', T + s * 1000, 50_000)]);
    oi.update('BTC', [ctx('binance_perp', T + 300_000, 90_000), ctx('bybit_perp', T + 300_000, 60_000)]);
    expect(host.querySelectorAll('th[scope="col"]')).toHaveLength(8);
    expect(host.querySelectorAll('th[scope="row"]')).toHaveLength(3);
    expect(host.textContent).toContain('Open interest by venue · BTC');
    expect(host.textContent).toMatch(/as of \d\d:\d\d/);
    expect(host.querySelector('td.oi-down')!.textContent).toBe('−10K');
    expect(host.querySelector('td.oi-up')!.textContent).toBe('+10K');
  });
  it('ignores a late message for another coin once a coin is set', () => {
    const host = document.createElement('div');
    const oi = mountOiVenues(host, { demo: false });
    oi.setCoin('ETH');
    oi.update('ETH', [ctx('binance_perp', T, 100)]);
    oi.update('BTC', [ctx('binance_perp', T + 60_000, 5)]);
    expect(host.textContent).toContain('· ETH');
    expect(host.textContent).not.toContain('· BTC');
  });
  it('the corner cell is a column header with hidden text', () => {
    const host = document.createElement('div');
    mountOiVenues(host, { demo: false }).update('BTC', [ctx('binance_perp', T, 1)]);
    expect(host.querySelector('thead th .oi-sr')!.textContent).toBe('Metric');
    expect(host.querySelectorAll('thead td')).toHaveLength(0);
  });
  it('demo mode says there is no data', () => {
    const host = document.createElement('div');
    mountOiVenues(host, { demo: true }).update('BTC', [ctx('binance_perp', T, 1)]);
    expect(host.textContent).toContain('No data in demo');
    expect(host.querySelector('table')).toBeNull();
  });
});

describe('missing open interest is not a zero reading', () => {
  afterEach(() => vi.unstubAllGlobals());
  const hl = (openInterest: unknown) => hyperliquidContext({ openInterest, markPx: '100', funding: '0' }, T);
  it.each([null, undefined, '', 'abc'])('Hyperliquid %j OI is dropped', value => {
    expect(hl(value)).toBeNull();
  });
  it('halves Hyperliquid open interest, which counts longs and shorts', () => {
    expect(hl('10')?.oiBase).toBe(5);
  });
  it('keeps a genuine zero', () => {
    expect(hl('0')?.oiBase).toBe(0);
    expect(hl(0)?.oiBase).toBe(0);
  });
  const bybit = async (row: Record<string, unknown>) => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (!String(url).includes('bybit')) throw new Error('offline');
      return { ok: true, json: async () => ({ time: T, result: { list: [{ markPrice: '100', fundingRate: '0', ...row }] } }) };
    });
    const seen: DerivativeContext[] = [];
    await derivativeSnapshots('BTC', value => seen.push(value));
    return seen.find(value => value.venue === 'bybit_perp');
  };
  it.each([null, undefined, '', 'abc'])('Bybit %j OI is dropped', async value => {
    expect(await bybit({ openInterest: value })).toBeUndefined();
    expect(await bybit({ singleOpenInterest: value, openInterest: value })).toBeUndefined();
  });
  it('Bybit keeps zero and halves the combined figure only as a fallback', async () => {
    expect((await bybit({ openInterest: '0' }))?.oiBase).toBe(0);
    expect((await bybit({ openInterest: '10' }))?.oiBase).toBe(5);
    expect((await bybit({ singleOpenInterest: '7', openInterest: '10' }))?.oiBase).toBe(7);
  });
});

it('restores five-minute changes for the selected market and excludes unlisted venues', () => {
  const book = new OiVenueBook();
  rememberMarket({ coin: 'NATGAS', price: 4, oi_usd: 12e6, oi: { bitget_perp: 12e6 },
    feeds: { bitget_perp: { wire: 'NATGAS', units: 1, scale: 1, linear: true } } });
  book.setCoin('NATGAS');
  book.restore('NATGAS', [{ t: T, usd: 400, legs: { bitget_perp: [100, 4] } }]);
  book.restore('BTC', [{ t: T, usd: 800, legs: { bitget_perp: [200, 4] } }]);
  const table = book.update('NATGAS', [ctx('bitget_perp', T + 310_000, 110)]);
  expect(table.cells).toEqual([{ name: 'Bitget', oi: 110, delta: 10, share: 1 }]);
  expect(table.totalDelta).toBe(10);
  book.setCoin('ETH');
  expect(book.update('NATGAS', [ctx('bitget_perp', T + 320_000, 110)]).totalDelta).toBeNull();
});
