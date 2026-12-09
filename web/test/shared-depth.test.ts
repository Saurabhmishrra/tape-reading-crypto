import { expect, it, vi } from 'vitest';
import { DEPTH_HISTORY_MS } from '../src/data/heatHistory';
import { decodeSharedDepth, depthWindows, fetchSharedDepth } from '../src/data/sharedDepth';

it('restores only observed, in-range seconds for the requested market', () => {
  const now = 1_800_000_100_000;
  const row = (t: number) => [t, 47_500, 8, [20e6, 0], [0, 10e6]];
  const payload = { version: 1, market: 'BTC', columns: [row(now), row(now - 3000),
    row(now - DEPTH_HISTORY_MS - 1000), row(now + 1000), [now - 1000, 47_500, 8, [-1], [2]]] };
  expect(decodeSharedDepth(payload, 'BTC', now)).toEqual([now - 3000, now].map(t => ({ t,
    p0: 47_500, archivedVenues: 8, bin: 10, bids: Float32Array.of(20e6, 0), asks: Float32Array.of(0, 10e6) })));
  expect(() => decodeSharedDepth(payload, 'ETH', now)).toThrow();
});

it('requests only the gap after the last observed column and skips unsupported markets', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ version: 1, market: 'BTC', columns: [] }));
  const endpoint = 'https://example.test/depth/';
  const after = 1_800_000_100_000;
  await expect(fetchSharedDepth('BTC', after, null, fetcher, endpoint)).resolves.toEqual([]);
  expect(String(fetcher.mock.calls[0]?.[0])).toBe(`https://example.test/depth/BTC?after=${after}`);
  await expect(fetchSharedDepth('SOL', null, null, fetcher, endpoint)).resolves.toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('restores the recent five minutes first, then pages backwards without holes or overlap', async () => {
  const now = 1_800_000_100_000;
  const pages = depthWindows(now, null);
  expect(pages[0]).toEqual({ after: now - 300_000, until: now });
  expect(pages.at(-1)!.after).toBe(now - DEPTH_HISTORY_MS);
  pages.slice(1).forEach((page, i) => expect(page.until).toBe(pages[i]!.after));
  expect(depthWindows(now, now - 4200)).toEqual([{ after: now - 4200, until: now }]);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ version: 1, market: 'BTC', columns: [] }));
  const page = pages[1]!;
  await fetchSharedDepth('BTC', page.after, page.until, fetcher, 'https://example.test');
  expect(new URL(String(fetcher.mock.calls[0]![0])).search).toBe(`?after=${page.after}&until=${page.until}`);
});
