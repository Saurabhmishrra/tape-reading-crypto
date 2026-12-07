import type { Coin } from '../types';
import type { StudySample } from './study';
import type { CaptureChunk, CaptureEvent, CaptureHealth } from './types';

const DB = 'trc-capture-v1';
const CHECKPOINT_MS = 60_000;
const ENVELOPE_BYTES = 256;
const utf8 = new TextEncoder();

/** UTF-8 length of a serialized payload, which is what the browser stores. */
export const payloadBytes = (payload: string) => utf8.encode(payload).length;
const MIB = 1024 * 1024;
const DAY = 86_400_000;
const LIMITS = { chunks: { bytes: 192 * MIB, age: 2 * DAY }, study: { bytes: 48 * MIB, age: 14 * DAY } };
type Store = keyof typeof LIMITS;

interface Segment {
  coin: Coin;
  session: string;
  number: number;
  start: number;
  end: number;
  bytes: number;
  payload: string;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function database() {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 2);
    request.onupgradeneeded = event => {
      if (event.oldVersion === 1) {
        for (const name of ['chunks', 'study']) request.transaction!.objectStore(name).createIndex('sessionTime', ['session', 'end']);
        return;
      }
      for (const name of ['chunks', 'study']) {
        const store = request.result.createObjectStore(name, { keyPath: ['session', 'number'] });
        store.createIndex('end', 'end');
        store.createIndex('coin', ['coin', 'end']);
        store.createIndex('session', ['session', 'number']);
        store.createIndex('sessionTime', ['session', 'end']);
      }
      request.result.createObjectStore('bytes');
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); dbPromise = undefined; };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function put(tx: IDBTransaction, name: Store, segment: Segment, now: number) {
  const store = tx.objectStore(name), bytes = tx.objectStore('bytes');
  const count = bytes.get(name);
  store.add(segment);
  count.onsuccess = () => {
    let total = Number(count.result ?? 0) + segment.bytes;
    const cursor = store.index('end').openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item || total <= LIMITS[name].bytes && Number(item.key) >= now - LIMITS[name].age) {
        bytes.put(total, name);
        return;
      }
      total -= (item.value as Segment).bytes;
      item.delete();
      item.continue();
    };
  };
}

async function write(chunk: CaptureChunk) {
  const hasStudy = chunk.samples.length > 0;
  const tx = (await database()).transaction(hasStudy ? ['chunks', 'study', 'bytes'] : ['chunks', 'bytes'], 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Capture transaction aborted'));
  });
  const { coin, session, number, start, end } = chunk;
  const pack = (value: unknown): Segment => {
    const payload = JSON.stringify(value);
    return { coin, session, number, start, end, bytes: payloadBytes(payload) + ENVELOPE_BYTES, payload };
  };
  put(tx, 'chunks', pack(chunk.events), end);
  if (hasStudy) put(tx, 'study', pack(chunk.samples), end);
  return done;
}

export class MarketRecorder {
  private session = globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + '-' + Math.random();
  private number = 0;
  private queue: CaptureEvent[] = [];
  private samples: StudySample[] = [];
  private inFlight: Promise<void> | null = null;
  private checkpointAt = -Infinity;
  private lastAt = -Infinity;
  readonly health: CaptureHealth = { state: typeof indexedDB === 'undefined' ? 'unavailable' : 'ready',
    recording: false, retainedMs: 0, events: 0, rejected: 0, duplicates: 0, late: 0, unlinked: 0, gaps: 0 };

  /** Settles once health.retainedMs reflects what is already stored for this coin (reload, coin switch). */
  readonly loaded: Promise<void>;

  constructor(private coin: Coin) {
    this.loaded = typeof indexedDB === 'undefined' ? Promise.resolve()
      : retainedSpan(coin).then(span => { this.health.retainedMs = Math.max(this.health.retainedMs, span); }, () => {});
  }

  /** Capture is off until the user asks; turning it off keeps what was already queued. */
  setRecording(on: boolean) {
    if (on === this.health.recording) return;
    if (on && this.health.state !== 'ready') return;
    this.health.recording = on;
    if (on) this.checkpointAt = -Infinity;
    else this.flush();
  }

  record(event: CaptureEvent) {
    if (event.kind === 'rejected') {
      this.health.rejected++;
      if (event.reason === 'duplicate') this.health.duplicates++;
      if (event.reason === 'late') this.health.late++;
      if (event.reason === 'unlinked') this.health.unlinked++;
    }
    if (event.kind === 'boundary') this.health.gaps++;
    if (!this.health.recording || this.health.state !== 'ready') return;
    if (this.queue.length >= 30_000) {
      this.health.state = 'overflow';
      this.health.recording = false; // stopped for good: nothing more is written, and the UI can say why
      return;
    }
    const at = Math.max(event.at, this.lastAt);
    this.lastAt = at;
    this.queue.push(at === event.at ? event : { ...event, at });
    if (this.queue.length >= 2_000) this.flush();
  }

  checkpoint(now: number, books: () => Extract<CaptureEvent, { kind: 'checkpoint' }>['books']) {
    if (!this.health.recording || this.health.state !== 'ready' || now - this.checkpointAt < CHECKPOINT_MS) return;
    this.checkpointAt = now;
    this.record({ at: now, kind: 'checkpoint', books: books() });
  }

  sample(sample: StudySample) {
    if (this.health.recording && this.health.state === 'ready') this.samples.push(sample);
  }

  flush() {
    if (this.inFlight || !this.queue.length) return;
    const events = this.queue.splice(0), samples = this.samples.splice(0);
    const start = events[0]!.at, end = events.at(-1)!.at;
    this.inFlight = write({ coin: this.coin, session: this.session, number: this.number++, start, end, events, samples })
      .then(async () => {
        this.health.events += events.length;
        this.health.retainedMs = await retainedSpan(this.coin);
      })
      .catch(() => {
        this.health.state = 'storage error';
        this.health.recording = false;
        this.queue = [];
        this.samples = [];
      }).finally(() => {
        this.inFlight = null;
        if (this.queue.length >= 2_000 || this.health.state === 'overflow') this.flush();
      });
  }

  async close() {
    await this.inFlight;
    this.flush();
    await this.inFlight;
  }
}

/** Newest minus oldest stored event for one coin. */
async function retainedSpan(coin: Coin) {
  const store = (await database()).transaction('chunks').objectStore('chunks');
  const range = IDBKeyRange.bound([coin, 0], [coin, Infinity]);
  const edge = (direction: IDBCursorDirection) => new Promise<Segment | null>((resolve, reject) => {
    const query = store.index('coin').openCursor(range, direction);
    query.onerror = () => reject(query.error);
    query.onsuccess = () => resolve(query.result ? query.result.value as Segment : null);
  });
  const [oldest, newest] = await Promise.all([edge('next'), edge('prev')]);
  return oldest && newest ? Math.max(0, newest.end - oldest.start) : 0;
}

async function readSegments(name: Store, key: 'coin' | 'sessionTime', range: IDBKeyRange,
    accept: (row: Segment) => boolean) {
  const store = (await database()).transaction(name).objectStore(name);
  return new Promise<void>((resolve, reject) => {
    const query = store.index(key).openCursor(range, key === 'coin' ? 'prev' : 'next');
    query.onerror = () => reject(query.error);
    query.onsuccess = () => {
      const item = query.result;
      if (!item || !accept(item.value as Segment)) { resolve(); return; }
      item.continue();
    };
  });
}

export async function captureSessions(coin: Coin) {
  const store = (await database()).transaction('chunks').objectStore('chunks');
  return new Promise<Array<{ session: string; start: number; end: number }>>((resolve, reject) => {
    const sessions = new Map<string, { session: string; start: number; end: number }>();
    const query = store.index('coin').openKeyCursor(IDBKeyRange.bound([coin, 0], [coin, Infinity]), 'prev');
    query.onerror = () => reject(query.error);
    query.onsuccess = () => {
      const cursor = query.result;
      if (cursor) {
        const [session] = cursor.primaryKey as [string, number];
        const [, end] = cursor.key as [Coin, number];
        const s = sessions.get(session);
        if (s) s.start = end;
        else sessions.set(session, { session, start: end, end });
        cursor.continue();
        return;
      }
      const values = [...sessions.values()];
      if (!values.length) { resolve(values); return; }
      let unread = values.length;
      for (const s of values) {
        const first = store.index('session').get(IDBKeyRange.bound([s.session, 0], [s.session, Infinity]));
        first.onerror = () => reject(first.error);
        first.onsuccess = () => {
          if (first.result) s.start = (first.result as Segment).start;
          if (--unread === 0) resolve(values);
        };
      }
    };
  });
}

export async function readCapture(session: string, from: number, to: number) {
  const events: CaptureEvent[] = [];
  let anchor = false;
  let bytes = 0;
  const maxBytes = 16 * MIB;
  await readSegments('chunks', 'sessionTime', IDBKeyRange.bound([session, Math.max(0, from - 25_000)], [session, to + 60_000]), segment => {
    if (segment.start > to || bytes >= maxBytes) return false;
    const data = JSON.parse(segment.payload) as CaptureEvent[];
    bytes += segment.bytes;
    for (const event of data) {
      if (event.at > to) break;
      if (event.kind === 'checkpoint' && (event.at <= from || !anchor)) {
        events.length = 0;
        anchor = true;
      }
      if (anchor) events.push(event);
    }
    return true;
  });
  return { events, limited: bytes >= maxBytes };
}

export async function readStudy(coin: Coin) {
  const samples: StudySample[] = [], seen = new Set<string>();
  await readSegments('study', 'coin', IDBKeyRange.bound([coin, Date.now() - LIMITS.study.age], [coin, Infinity]), segment => {
    const rows = JSON.parse(segment.payload) as StudySample[];
    for (const row of rows) {
      if (row.tradeId) {
        const id = row.venue + ':' + row.tradeId;
        if (seen.has(id)) continue;
        seen.add(id);
      }
      samples.push(row);
    }
    return true;
  });
  return samples;
}
