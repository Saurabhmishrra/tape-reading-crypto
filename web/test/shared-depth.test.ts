import { expect, it, vi } from 'vitest';
import { DEPTH_HISTORY_MS } from '../src/data/heatHistory';
import { decodeSharedDepth, fetchSharedDepth } from '../src/data/sharedDepth';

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
  await expect(fetchSharedDepth('BTC', after, fetcher, endpoint)).resolves.toEqual([]);
  expect(String(fetcher.mock.calls[0]?.[0])).toBe(`https://example.test/depth/BTC?after=${after}`);
  await expect(fetchSharedDepth('SOL', null, fetcher, endpoint)).resolves.toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
