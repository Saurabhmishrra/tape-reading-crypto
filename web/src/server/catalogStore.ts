import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { DEPTH_HISTORY_MS } from '../data/heatHistory';
import { BOOK_MINUTES_MS } from '../data/sharedDepth';
import type { GridColumn } from '../types';

const CVD_MS = 8 * 3_600_000;
const BUCKET = 5000;

// Use a smaller compression workspace per row. All rows remain standard raw DEFLATE.
const compression = { level: 1, memLevel: 5, windowBits: 13 };
function rounded(cells: Float32Array) {
  const out = new Array<number>(cells.length);
  for (let i = 0; i < cells.length; i++) out[i] = Math.round(cells[i]!);
  return out;
}

/** Keep the rolling catalog on disk. Only the requested instrument and window are inflated. */
export class CatalogStore {
  private db: DatabaseSync;
  private insertBook;
  private insertFlow;
  private books;
  private flows;
  private pruneBooks;
  private pruneFlow;
  private lastTrim = -Infinity;

  constructor(path: string) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = this.db = new sqlite.DatabaseSync(path);
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA cache_size=-4096;
      CREATE TABLE IF NOT EXISTS books (
        step INTEGER, t INTEGER, market TEXT, row BLOB NOT NULL, PRIMARY KEY(step,t,market)
      );
      CREATE INDEX IF NOT EXISTS books_market ON books(market,step,t);
      CREATE TABLE IF NOT EXISTS flow (
        t INTEGER, market TEXT, perp INTEGER, spot INTEGER, mask INTEGER, boundary INTEGER, PRIMARY KEY(t,market)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS flow_market ON flow(market,t);
    `);
    this.insertBook = db.prepare('INSERT OR IGNORE INTO books VALUES(?,?,?,?)');
    this.insertFlow = db.prepare('INSERT OR IGNORE INTO flow VALUES(?,?,?,?,?,?)');
    this.books = db.prepare('SELECT row FROM books WHERE market=? AND step=? AND t>? AND t<=? ORDER BY t');
    this.flows = db.prepare('SELECT t,perp,spot,mask,boundary FROM flow WHERE market=? AND t>=? AND t<=? ORDER BY t');
    this.pruneBooks = db.prepare('DELETE FROM books WHERE step=? AND t<?');
    this.pruneFlow = db.prepare('DELETE FROM flow WHERE t<?');
  }

  close() { this.db.close(); }

  sample(now: number, write: () => void) {
    this.db.exec('BEGIN');
    try {
      write();
      if (now - this.lastTrim >= 10_000) {
        this.pruneBooks.run(1000, now - DEPTH_HISTORY_MS);
        this.pruneBooks.run(60_000, now - BOOK_MINUTES_MS);
        this.pruneFlow.run(now - CVD_MS);
        this.lastTrim = now;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  second(coin: string, col: GridColumn) {
    const row = JSON.stringify([col.t, col.p0, col.archivedVenues, rounded(col.bids), rounded(col.asks), col.bin]);
    this.insertBook.run(1000, col.t, coin, deflateRawSync(row, compression));
  }

  minute(coin: string, row: { t: number; json: string }, bin: number) {
    this.insertBook.run(60_000, row.t, coin, deflateRawSync(row.json.slice(0, -1) + ',' + bin + ']', compression));
  }

  flow(coin: string, t: number, perp: number, spot: number, mask: number, boundary: boolean) {
    this.insertFlow.run(t, coin, Math.round(perp), Math.round(spot), mask, Number(boundary));
  }

  payload(coin: string, series: string | null, after: number, until: number, now = Date.now()) {
    if (series === 'cvd') {
      const keys: number[] = [], perp: number[] = [], spot: number[] = [], coverage: number[] = [], breaks: number[] = [];
      for (const r of this.flows.iterate(coin, now - CVD_MS, now - BUCKET)) {
        const t = Number(r.t);
        if (keys.length && (r.boundary || t !== keys.at(-1)! + BUCKET)) breaks.push(t);
        keys.push(t); perp.push(Number(r.perp)); spot.push(Number(r.spot)); coverage.push(Number(r.mask));
      }
      return JSON.stringify({ version: 1, market: coin, bucketMs: BUCKET, keys, perp, spot, coverage, breaks,
        end: keys.length ? keys.at(-1)! + BUCKET : 0 });
    }
    const minute = series === 'book1m';
    const from = Math.max(after, now - (minute ? BOOK_MINUTES_MS : DEPTH_HISTORY_MS) - 1);
    const rows: string[] = [];
    for (const r of this.books.iterate(coin, minute ? 60_000 : 1000, from, Math.min(now, until))) {
      rows.push(inflateRawSync(r.row as Uint8Array, { maxOutputLength: 256 * 1024 }).toString());
    }
    return `{"version":1,"market":"${coin}",${minute ? '"step":60000,' : ''}"columns":[${rows.join(',')}]}`;
  }
}
