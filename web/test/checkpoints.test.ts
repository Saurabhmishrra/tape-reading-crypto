import { expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Checkpoints } from '../src/server/checkpoints';
import { decodeSharedDepth, decodeBookMinutes } from '../src/data/sharedDepth';

it('persists changed intervals only, including backfills, and expires managed files without touching other data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trc-history-'));
  const t = 1_800_000_000_000;
  try {
    const archive = new Checkpoints(dir, 'BTC', 1000, 60000);
    const row = (i: number) => ({ t: t + i * 1000, json: JSON.stringify([t + i * 1000, 40000, 3, [1], [2]]) });
    const rows = [row(0), row(3), row(30)];
    await archive.save(rows, t + 30000);
    const paths = (await readdir(dir)).sort().map(f => join(dir, f));
    expect(paths).toHaveLength(2);
    const closed = (await stat(paths[0]!)).ino;
    rows.push(row(31));
    await archive.save(rows, t + 31000);
    expect((await stat(paths[0]!)).ino).toBe(closed);
    rows.splice(1, 0, row(1));
    await archive.save(rows, t + 31000);
    const restored = new Checkpoints(dir, 'BTC', 1000, 60000);
    const read = async () => {
      const ts = [];
      for await (const page of restored.read(t + 31000)) ts.push(...decodeSharedDepth(page, 'BTC', t + 31000).map(c => c.t));
      return ts.sort();
    };
    expect(await read()).toEqual(rows.map(r => r.t));
    await writeFile(paths[1]!, 'truncated');
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try { expect(await read()).toEqual(rows.slice(0, 3).map(r => r.t)); expect(warn).toHaveBeenCalled(); }
    finally { warn.mockRestore(); }
    await writeFile(join(dir, 'BTC.json'), '{}');
    await restored.save([], t + 121000);
    expect(await readdir(dir)).toEqual(['BTC.json']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('round-trips minute counts and rejects seconds on the minute channel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trc-history-'));
  const t = 1_800_000_000_000;
  try {
    const files = new Checkpoints(dir, 'ETH', 60000, 86400000);
    await files.save([{ t, json: JSON.stringify([t, 1500, 4, [12], [8], 58]) }], t + 60000);
    const rows = [];
    for await (const page of files.read(t + 60000)) rows.push(...decodeBookMinutes(page, 'ETH', t + 60000));
    expect(rows).toMatchObject([{ t, p0: 1500, n: 58, archivedVenues: 4 }]);
    for await (const _ of new Checkpoints(dir, 'ETH', 1000, 1800000).read(t + 60000)) throw Error('wrong channel');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
