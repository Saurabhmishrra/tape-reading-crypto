import { afterEach, expect, it, vi } from 'vitest';
import { CvdSeries } from '../src/data/cvd';
import { decodeSharedCvd, fetchSharedCvd } from '../src/data/sharedCvd';
import { cvdPayload, restoreCvdText } from '../src/server/cvdHistory';

afterEach(() => { vi.useRealTimers(); });

const now = 1_800_000_100_000;
const base = Math.floor(now / 5000) * 5000;
const good = () => ({ version: 1, market: 'BTC', bucketMs: 5000, keys: [base - 10_000, base - 5000, base],
  perp: [1, 2, 3], spot: [4, 5, 6], breaks: [base], end: base + 5000 });
const bad = (patch: Record<string, unknown>) => () => decodeSharedCvd({ ...good(), ...patch }, 'BTC', now);

function series() {
  const s = new CvdSeries();
  const buy = new Float32Array(24), sell = new Float32Array(24);
  buy[0] = 1234.6; sell[1] = 99.2; buy[13] = 777.7; sell[14] = 5000.4;
  s.addLanes({ t0: base - 60_000, dt: 1000, n: 2, buy, sell }, VENUE_KINDS);
  s.addLanes({ t0: base - 20_000, dt: 1000, n: 2, buy, sell }, VENUE_KINDS);
  return s;
}
const VENUE_KINDS = [...Array(6).fill('perp'), ...Array(6).fill('spot')] as ('perp' | 'spot')[];

it('round-trips a server series through the payload', () => {
  const s = series();
  const back = decodeSharedCvd(JSON.parse(cvdPayload('BTC', s)), 'BTC', now);
  const a = back.lines(base - 100_000, base), b = s.lines(base - 100_000, base);
  expect(a.perp.length).toBe(b.perp.length);
  a.perp.forEach((p, i) => { expect(p === null).toBe(b.perp[i] === null); if (p) expect(Math.abs(p.v - b.perp[i]!.v)).toBeLessThan(1.01); });
  a.spot.forEach((p, i) => { if (p) expect(Math.abs(p.v - b.spot[i]!.v)).toBeLessThan(1.01); });
  expect(back.toJSON().coverage).toEqual(s.toJSON().coverage);
  expect(back.endT()).toBe(s.endT());
});

it('accepts an empty series', () => {
  expect(decodeSharedCvd(JSON.parse(cvdPayload('ETH', new CvdSeries())), 'ETH', now).firstT()).toBeNull();
});

it('accepts a good payload and drops unknown breaks', () => {
  const s = decodeSharedCvd({ ...good(), breaks: [base, 42] }, 'BTC', now);
  expect(s.firstT()).toBe(base - 10_000);
  expect((s.toJSON() as { breaks: number[] }).breaks).toEqual([base]);
});

it('rejects bad headers and rows', () => {
  expect(bad({ coverage: [0] })).toThrow();
  expect(bad({ coverage: [0, 4096, null] })).toThrow();
  expect(bad({ version: 2 })).toThrow('Invalid CVD history');
  expect(() => decodeSharedCvd(good(), 'ETH', now)).toThrow('Invalid CVD history');
  expect(() => decodeSharedCvd(null, 'BTC', now)).toThrow('Invalid CVD history');
  expect(bad({ bucketMs: 1000 })).toThrow();
  expect(bad({ perp: [1, 2] })).toThrow();
  expect(bad({ spot: [4, 5] })).toThrow();
  expect(bad({ keys: 'x' })).toThrow();
  expect(bad({ keys: [base - 5000, base - 10_000, base] })).toThrow();
  expect(bad({ keys: [base - 5000, base - 5000, base] })).toThrow();
  expect(bad({ keys: [base - 10_000, base - 5000, base + 1] })).toThrow();
  expect(bad({ keys: [base - 10_000.5, base - 5000, base] })).toThrow();
  expect(bad({ keys: [base - 9 * 3_600_000, base - 5000, base] })).toThrow();
  expect(bad({ keys: [base - 10_000, base - 5000, base + 120_000] })).toThrow();
  expect(bad({ perp: [1, 2, NaN] })).toThrow();
  expect(bad({ perp: [1, 2, null] })).toThrow();
  expect(bad({ spot: [1, 2, 2e12] })).toThrow();
  expect(bad({ perp: [1, 2, '3'] })).toThrow();
  expect(bad({ breaks: 'x' })).toThrow();
  expect(bad({ end: 'x' })).toThrow();
  expect(bad({ end: base - 1 })).toThrow();
  expect(bad({ end: null })).toThrow();
  const n = 8 * 3600 / 5 + 3;
  expect(bad({ keys: Array.from({ length: n }, (_, i) => base - (n - 1 - i) * 5000), perp: Array(n).fill(0), spot: Array(n).fill(0) })).toThrow();
});

it('requests the cvd series and skips unsupported markets', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(good()));
  const s = await fetchSharedCvd('BTC', fetcher, 'https://example.test/depth/');
  expect(s?.firstT()).toBe(base - 10_000);
  await fetchSharedCvd('BTC', fetcher, 'https://example.test/depth');
  expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://example.test/depth/BTC?series=cvd');
  expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://example.test/depth/BTC?series=cvd');
  await expect(fetchSharedCvd('SOL', fetcher, 'https://example.test/depth')).resolves.toBeNull();
  await expect(fetchSharedCvd('BTC', fetcher, '')).resolves.toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
  const fail = vi.fn<typeof fetch>().mockResolvedValue(new Response('x', { status: 500 }));
  await expect(fetchSharedCvd('BTC', fail, 'https://example.test/depth')).rejects.toThrow('500');
});

const H8 = 8 * 3_600_000;
function savedFile(savedAt: number, newestAge = 0) {
  const last = Math.floor((savedAt - newestAge) / 5000) * 5000;
  const n = H8 / 5000;
  const keys = Array.from({ length: n + 1 }, (_, i) => last - (n - i) * 5000);
  return { version: 1, market: 'BTC', bucketMs: 5000, keys, perp: keys.map((_, i) => i), spot: keys.map((_, i) => -i),
    breaks: [keys[10], keys[n - 5]], end: last + 5000 };
}

it('restores a file saved 10 minutes ago with a full 8 h window', () => {
  const saved = savedFile(now - 600_000);
  const reasons: string[] = [];
  const s = restoreCvdText(JSON.stringify(saved), 'BTC', now, r => reasons.push(r))!;
  expect(s).not.toBeNull();
  expect(reasons).toEqual([]);
  expect(s.firstT()!).toBeGreaterThanOrEqual(now - H8);
  const j = s.toJSON() as { keys: number[]; perp: number[]; spot: number[]; breaks: number[] };
  const n = saved.keys.length;
  expect(j.keys.at(-1)).toBe(saved.keys[n - 1]);
  expect(j.perp.at(-1)).toBe(n - 1);
  expect(j.spot.at(-1)).toBe(-(n - 1));
  expect(j.breaks).toEqual([saved.keys[n - 6]]); // the break on a dropped key is gone
});

it('treats a file whose newest key is 9 h old, or garbage, as missing', () => {
  const why: string[] = [];
  expect(restoreCvdText(JSON.stringify(savedFile(now - 9 * 3_600_000)), 'BTC', now, r => why.push(r))).toBeNull();
  expect(restoreCvdText('not json {', 'BTC', now, r => why.push(r))).toBeNull();
  expect(why[0]).toContain('too old');
  expect(why[1]).toContain('invalid');
});

it('starts a new segment when lanes resume after downtime', () => {
  const saved = savedFile(now - 600_000);
  const s = restoreCvdText(JSON.stringify(saved), 'BTC', now)!;
  const buy = new Float32Array(12).fill(10), sell = new Float32Array(12);
  s.addLanes({ t0: s.endT()! + 600_000, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  const { perp } = s.lines(now - 700_000, now + 100_000);
  expect(perp.some(p => p === null)).toBe(true);
});

it('rejects an end far in the future, an end past the last bucket, and too many breaks', () => {
  expect(bad({ end: now + 24 * 3_600_000 })).toThrow('Invalid CVD history');
  expect(bad({ end: base + 5000 + 5000 })).toThrow('Invalid CVD history');
  expect(bad({ end: base + 5000 + 1 })).toThrow('Invalid CVD history');
  expect(bad({ breaks: Array(6000).fill(base) })).toThrow('Invalid CVD history');
});

it('a payload with a bad perp or spot value is cleaned to 0 for that bucket and still decodes', () => {
  const s = new CvdSeries();
  const buy = new Float32Array(12), sell = new Float32Array(12);
  buy[0] = 100;
  for (let i = 0; i < 4; i++) s.addLanes({ t0: base - 20_000 + i * 5000, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  const raw = s.toJSON() as { perp: number[]; spot: number[] };
  raw.perp[0] = NaN; raw.perp[1] = Infinity; raw.spot[2] = 1e13;
  const back = decodeSharedCvd(JSON.parse(cvdPayload('BTC', s)), 'BTC', now);
  const j = back.toJSON() as { perp: number[]; spot: number[] };
  expect(j.perp.slice(0, 2)).toEqual([0, 0]);
  expect(j.spot[2]).toBe(0);
  expect(j.perp[2]).toBe(100);
});

it('breakNext marks a break at the next chunk even for a gap under 15 s', () => {
  const s = new CvdSeries();
  const buy = new Float32Array(12), sell = new Float32Array(12);
  s.addLanes({ t0: base, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  s.addLanes({ t0: base + 6000, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  expect((s.toJSON() as { breaks: number[] }).breaks).toEqual([]);
  s.breakNext();
  s.addLanes({ t0: base + 12_000, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  expect((s.toJSON() as { breaks: number[] }).breaks).toEqual([base + 10_000]);
  s.addLanes({ t0: base + 17_000, dt: 1000, n: 1, buy, sell }, VENUE_KINDS);
  expect((s.toJSON() as { breaks: number[] }).breaks).toEqual([base + 10_000]);
});
