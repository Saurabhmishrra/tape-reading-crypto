import { describe, expect, it, vi } from 'vitest';
import { BookMinutes, MAX_MINUTE_CELLS, restoreBookMinutesText, round3 } from '../src/server/bookMinutes';
import { BOOK_MINUTES_MS, decodeBookMinutes, fetchBookMinutes, minuteWindows } from '../src/data/sharedDepth';
import { historyStartTime, minuteDrawSpan, minuteStripSpan, paintMinuteColumn } from '../src/ui/map/minuteLayer';
import type { GridColumn } from '../src/types';

const M = 60_000;
const T = Math.floor(1_800_000_000_000 / M) * M;
const col = (t: number, p0: number, bids: number[], asks: number[], bin = 10): GridColumn =>
  ({ t, p0, bin, archivedVenues: 4, bids: Float32Array.from(bids), asks: Float32Array.from(asks) });
const fill = (agg: BookMinutes, minute: number, n: number, mk: (i: number) => GridColumn = i => col(minute + i * 1000, 50_000, [100, 200], [0, 300])) => {
  for (let i = 0; i < n; i++) agg.add(mk(i));
};
const parse = (agg: BookMinutes, now: number) => JSON.parse(agg.payload('BTC', -1, Infinity, now)).columns as any[];

describe('BookMinutes aggregator', () => {
  it('time-averages over absolute bins when columns have different p0', () => {
    const agg = new BookMinutes();
    // 10 columns at p0 50000 (bins 5000,5001) and 10 at p0 50010 (bins 5001,5002), same minute
    for (let i = 0; i < 10; i++) agg.add(col(T + i * 1000, 50_000, [100, 200], [0, 0]));
    for (let i = 10; i < 20; i++) agg.add(col(T + i * 1000, 50_010, [400, 600], [0, 50]));
    agg.add(col(T + M, 50_000, [1, 1], [1, 1])); // closes the minute
    const [row] = parse(agg, T + 2 * M);
    expect(row[0]).toBe(T);
    expect(row[1]).toBe(50_000);
    expect(row[5]).toBe(20);
    expect(row[3]).toEqual([50, 300, 300]); // bins 5000..5002: 10*100/20, (10*200+10*400)/20, 10*600/20
  });

  it('averages in time: a one-second flash is faint, a full-minute wall is full', () => {
    const agg = new BookMinutes();
    fill(agg, T, 60, i => col(T + i * 1000, 50_000, [i === 0 ? 6000 : 0, 1000], [0, 0]));
    agg.add(col(T + M, 50_000, [0, 0], [0, 0]));
    const [row] = parse(agg, T + 2 * M);
    expect(row[3]).toEqual([100, 1000]);
    expect(row[5]).toBe(60);
  });

  it('closes a minute only when a later one arrives and drops minutes with fewer than 10 samples', () => {
    const agg = new BookMinutes();
    fill(agg, T, 9);
    expect(agg.count).toBe(0);
    agg.add(col(T + M, 50_000, [1, 1], [1, 1]));
    expect(agg.count).toBe(0); // 9 samples: dropped
    fill(agg, T + M, 9, i => col(T + M + (i + 1) * 1000, 50_000, [1, 1], [1, 1])); // now 10 in minute 2
    expect(agg.count).toBe(0); // still open
    agg.add(col(T + 2 * M, 50_000, [1, 1], [1, 1]));
    expect(agg.count).toBe(1);
    expect(agg.newest).toBe(T + M);
  });

  it('ignores late columns and minutes it already holds', () => {
    const agg = new BookMinutes();
    fill(agg, T, 10);
    fill(agg, T + M, 10);
    agg.add(col(T + 5000, 50_000, [9, 9], [9, 9]));
    agg.add(col(T + 2 * M, 50_000, [1, 1], [1, 1]));
    expect(agg.count).toBe(2);
    expect(parse(agg, T + 3 * M).map(r => r[5])).toEqual([10, 10]);
  });

  it('rounds to 3 significant figures and clips to 4096 cells around the newest centre', () => {
    expect(round3(123_456)).toBe(123_000);
    expect(round3(1.4)).toBe(1);
    expect(round3(0)).toBe(0);
    const agg = new BookMinutes();
    const wide = (t: number, p0: number) => col(t, p0, new Array(3000).fill(10), new Array(3000).fill(0));
    for (let i = 0; i < 10; i++) agg.add(wide(T + i * 1000, 0));
    for (let i = 10; i < 20; i++) agg.add(wide(T + i * 1000, 30_000)); // union 6000 cells, newest centre ~ bin 4500
    agg.add(wide(T + M, 0));
    const [row] = parse(agg, T + 2 * M);
    expect(row[3]).toHaveLength(MAX_MINUTE_CELLS);
    expect(row[1] / 10).toBe(6000 - MAX_MINUTE_CELLS); // centred window would overrun the top, so it sits flush with it
  });

  it('keeps 24 h and trims older minutes as new ones close', () => {
    const agg = new BookMinutes();
    const total = 24 * 60 + 3;
    for (let m = 0; m < total; m++) {
      fill(agg, T + m * M, 10, i => col(T + m * M + i * 1000, 50_000, [1, 1], [1, 1]));
    }
    agg.add(col(T + total * M, 50_000, [1, 1], [1, 1]));
    expect(agg.count).toBe(24 * 60);
    const rows = parse(agg, T + total * M);
    expect(rows[0][0]).toBe(T + total * M - BOOK_MINUTES_MS);
    expect(rows.at(-1)[0]).toBe(T + (total - 1) * M);
    expect(rows).toHaveLength(24 * 60);
  });

  it('serves after/until windows and the documented payload shape', () => {
    const agg = new BookMinutes();
    for (let m = 0; m < 4; m++) fill(agg, T + m * M, 10, i => col(T + m * M + i * 1000, 50_000, [1, 1], [1, 1]));
    agg.add(col(T + 4 * M, 50_000, [1, 1], [1, 1]));
    const body = JSON.parse(agg.payload('BTC', T, T + 2 * M, T + 5 * M));
    expect(body).toMatchObject({ version: 1, market: 'BTC', step: 60_000 });
    expect(body.columns.map((r: number[]) => r[0])).toEqual([T + M, T + 2 * M]);
  });

  it('round-trips through the checkpoint text and the page decoder', () => {
    const agg = new BookMinutes();
    for (let m = 0; m < 3; m++) fill(agg, T + m * M, 12, i => col(T + m * M + i * 1000, 50_000 + m * 10, [123_456, 7], [0, 89_999]));
    agg.add(col(T + 3 * M, 50_000, [1, 1], [1, 1]));
    const now = T + 4 * M;
    const text = agg.payload('BTC', -1, Infinity, now);
    const saved = restoreBookMinutesText(text, 'BTC', now)!;
    expect(saved).toHaveLength(3);
    const again = new BookMinutes();
    again.restore(saved);
    expect(again.payload('BTC', -1, Infinity, now)).toBe(text);
    // a restored minute is not re-closed by a late live column
    again.add(col(T + 2 * M + 5000, 50_000, [1, 1], [1, 1]));
    expect(again.payload('BTC', -1, Infinity, now)).toBe(text);
  });

  it('survives a corrupt or wrong-market file', () => {
    const why = vi.fn();
    expect(restoreBookMinutesText('{not json', 'BTC', T, why)).toBeNull();
    expect(restoreBookMinutesText('{"version":1,"market":"ETH","step":60000,"columns":[]}', 'BTC', T, why)).toBeNull();
    expect(why).toHaveBeenCalledTimes(2);
  });
});

describe('decodeBookMinutes', () => {
  const now = T + 10 * M;
  const row = (t: number, over: Partial<Record<number, unknown>> = {}) => {
    const r: unknown[] = [t, 50_000, 4, [1000, 0], [0, 2000], 55];
    for (const [i, v] of Object.entries(over)) r[Number(i)] = v;
    return r;
  };
  const payload = (columns: unknown[]) => ({ version: 1, market: 'BTC', step: 60_000, columns });

  it('accepts good rows and sorts them', () => {
    const out = decodeBookMinutes(payload([row(T + M), row(T)]), 'BTC', now);
    expect(out.map(m => m.t)).toEqual([T, T + M]);
    expect(out[0]).toMatchObject({ p0: 50_000, bin: 10, archivedVenues: 4, n: 55 });
    expect(out[0]!.bids).toEqual(Float32Array.of(1000, 0));
  });

  it('rejects bad rows individually', () => {
    const bad = [
      row(T + 1000), row(now + M), row(now - BOOK_MINUTES_MS - M), // off-grid, future, too old
      row(T, { 1: 50_005 }), row(T, { 5: 0 }), row(T, { 3: [-1, 0] }), row(T, { 3: [1] }), row(T, { 4: [] }),
      row(T, { 3: new Array(4097).fill(1), 4: new Array(4097).fill(1) }), row(T, { 2: 0 }), [T, 1],
    ];
    expect(decodeBookMinutes(payload([...bad, row(T + 2 * M)]), 'BTC', now).map(m => m.t)).toEqual([T + 2 * M]);
  });

  it('rejects the whole payload on a wrong envelope or too many columns', () => {
    expect(() => decodeBookMinutes(payload([]), 'ETH', now)).toThrow();
    expect(() => decodeBookMinutes({ ...payload([]), step: 1000 }, 'BTC', now)).toThrow();
    expect(() => decodeBookMinutes({ ...payload([]), version: 2 }, 'BTC', now)).toThrow();
    expect(() => decodeBookMinutes(payload(new Array(1442).fill(row(T))), 'BTC', now)).toThrow();
    expect(() => decodeBookMinutes(null, 'BTC', now)).toThrow();
  });

  it('windows: newest 6 h first then older; refresh asks only for what is new', async () => {
    const w = minuteWindows(now, null);
    expect(w).toEqual([{ after: now - 6 * 3_600_000, until: now }, { after: now - BOOK_MINUTES_MS, until: now - 6 * 3_600_000 }]);
    expect(minuteWindows(now, now - 300_000)).toEqual([{ after: now - 300_000, until: now }]);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload([])));
    await fetchBookMinutes('BTC', w[0]!.after, w[0]!.until, fetcher, 'https://example.test');
    expect(new URL(String(fetcher.mock.calls[0]![0])).search).toBe(`?series=book1m&after=${w[0]!.after}&until=${w[0]!.until}`);
    await expect(fetchBookMinutes('SOL', null, null, fetcher, 'https://example.test')).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('minute layer helpers', () => {
  it('draws the minute layer only left of the first 1 s column', () => {
    const view = { t0: T, t1: T + 100 * M };
    expect(minuteDrawSpan(view, T + 10 * M, T + 60 * M, T + 50 * M)).toEqual({ t0: T + 10 * M, t1: T + 50 * M });
    expect(minuteDrawSpan(view, T + 10 * M, T + 60 * M, null)).toEqual({ t0: T + 10 * M, t1: T + 61 * M });
    expect(minuteDrawSpan(view, T + 10 * M, T + 60 * M, T + 5 * M)).toBeNull(); // 1 s heat starts before the minutes
    expect(minuteDrawSpan({ t0: T + 70 * M, t1: T + 90 * M }, T + 10 * M, T + 60 * M, T + 80 * M)).toBeNull();
    expect(minuteDrawSpan(view, null, null, T)).toBeNull();
  });

  it('moves the history start back to the oldest minute', () => {
    expect(historyStartTime(T + 1000, null)).toBe(T + 1000);
    expect(historyStartTime(T + 1000, T - 20 * M)).toBe(T - 20 * M);
    expect(historyStartTime(null, T - 20 * M)).toBe(T - 20 * M);
    expect(historyStartTime(null, null)).toBeNull();
  });

  it('sizes the strip over the union of prices and paints with the 1 s colours', () => {
    const mk = (t: number, p0: number, n: number) => ({ t, p0, bin: 10, archivedVenues: 4, n: 60,
      bids: Float32Array.from({ length: n }, () => 5e6), asks: new Float32Array(n) });
    const a = mk(T, 50_000, 3), b = mk(T + M, 50_100, 3);
    const span = minuteStripSpan([a, b], 10)!;
    expect(span).toEqual({ top: 50_130, rows: 13 });
    const d = new Uint8ClampedArray(span.rows * 4);
    paintMinuteColumn(d, a, span.top, span.rows, { lo: 1e5, hi: 1e7 });
    // cell i has price p0 + (i+1)*bin: rows (top - price)/bin = 12, 11, 10
    expect([10, 11, 12].every(r => d[r * 4 + 3] === 255)).toBe(true);
    expect(d[0 * 4 + 3]).toBe(0);
    expect(minuteStripSpan([], 10)).toBeNull();
  });
});
