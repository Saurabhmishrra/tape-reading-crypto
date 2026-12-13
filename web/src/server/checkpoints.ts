import { readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const compress = promisify(gzip), expand = promisify(gunzip);
type Row = Readonly<{ t: number; json: string }>;

export async function saveGzip(path: string, text: string) {
  const data = await compress(text, { level: 1 });
  await writeFile(path + '.tmp', data);
  await rename(path + '.tmp', path);
}

export async function readGzip(path: string) {
  return (await expand(await readFile(path), { maxOutputLength: 16 * 1024 * 1024 })).toString('utf8');
}

/** Time-aligned files keep closed intervals immutable. Only newly appended or backfilled rows
 * make a file dirty. Readers apply the exact rolling cutoff inside the oldest partial segment. */
export class Checkpoints {
  private readonly saved = new WeakSet<Row>();
  private readonly files = new Set<number>();
  private readonly prefix: string;
  private readonly span: number;

  constructor(private dir: string, private coin: 'BTC' | 'ETH', private step: 1000 | 60000, private keep: number) {
    this.prefix = coin + (step === 1000 ? '.sec.' : '.min.');
    this.span = 30 * step;
  }

  private path(t: number) { return join(this.dir, this.prefix + t + '.json.gz'); }

  async *read(now: number) {
    for (const name of await readdir(this.dir)) {
      if (!name.startsWith(this.prefix) || !name.endsWith('.json.gz')) continue;
      const t = Number(name.slice(this.prefix.length, -8));
      if (!Number.isSafeInteger(t) || t < 0 || t % this.span || this.path(t) !== join(this.dir, name)) continue;
      this.files.add(t);
      if (t + this.span <= now - this.keep || t > now) continue;
      try {
        const value = JSON.parse(await readGzip(this.path(t)));
        if (value.market !== this.coin || value.version !== 1 || (value.step ?? 1000) !== this.step ||
            !Array.isArray(value.columns) || value.columns.length > 30 ||
            !value.columns.every((r: unknown) => Array.isArray(r) && r[0] >= t && r[0] < t + this.span)) {
          throw new Error('Invalid segment');
        }
        yield value;
      } catch (error) {
        console.error('Skipping unreadable book segment', name, error);
      }
    }
  }

  async save(rows: readonly Row[], now: number) {
    // Collect immutable references before awaiting I/O. Live appends and expiry continue during compression.
    const pending = new Map<number, Row[]>();
    for (const r of rows) {
      if (r.t < now - this.keep || this.saved.has(r)) continue;
      pending.set(Math.floor(r.t / this.span) * this.span, []);
    }
    if (pending.size) for (const r of rows) {
      if (r.t >= now - this.keep) pending.get(Math.floor(r.t / this.span) * this.span)?.push(r);
    }
    for (const [t, group] of pending) {
      const step = this.step === 1000 ? '' : ',"step":60000';
      const text = `{"version":1,"market":"${this.coin}"${step},"columns":[${group.map(r => r.json).join(',')}]}`;
      await saveGzip(this.path(t), text);
      this.files.add(t);
      for (const r of group) this.saved.add(r);
    }
    for (const t of this.files) if (t + this.span <= now - this.keep) {
      try { await unlink(this.path(t)); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
      this.files.delete(t);
    }
  }
}
