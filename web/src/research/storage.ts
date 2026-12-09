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

interface SessionBounds { coin: Coin; session: string; start: number; end: number }

const sessionRange = (session: string) => IDBKeyRange.bound([session, 0], [session, Infinity]);

function repairBounds(chunks: IDBObjectStore, sessions: IDBObjectStore, session: string) {
  const first = chunks.index('session').openCursor(sessionRange(session));
  first.onsuccess = () => {
    const head = first.result?.value as Segment | undefined;
    if (!head) { sessions.delete(session); return; }
    const last = chunks.index('sessionTime').openKeyCursor(sessionRange(session), 'prev');
    last.onsuccess = () => {
      const [, end] = last.result!.key as [string, number];
      sessions.put({ coin: head.coin, session, start: head.start, end } satisfies SessionBounds);
    };
  };
}

let dbPromise: Promise<IDBDatabase> | undefined;

function database() {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 3);
    request.onupgradeneeded = event => {
      if (!event.oldVersion) {
        for (const name of ['chunks', 'study']) {
          const store = request.result.createObjectStore(name, { keyPath: ['session', 'number'] });
          store.createIndex('end', 'end');
          store.createIndex('coin', ['coin', 'end']);
          store.createIndex('session', ['session', 'number']);
          store.createIndex('sessionTime', ['session', 'end']);
        }
        request.result.createObjectStore('bytes');
      } else if (event.oldVersion === 1) {
        for (const name of ['chunks', 'study']) request.transaction!.objectStore(name).createIndex('sessionTime', ['session', 'end']);
      }
      const sessions = request.result.createObjectStore('sessions', { keyPath: 'session' });
      sessions.createIndex('coin', 'coin');
      if (event.oldVersion) {
        const chunks = request.transaction!.objectStore('chunks');
        const scan = chunks.index('session').openKeyCursor();
        scan.onsuccess = () => {
          const row = scan.result;
          if (!row) return;
          const [id] = row.key as [string, number];
          repairBounds(chunks, sessions, id);
          row.continue([id + '\0', 0]);
        };
      }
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
    const pruned = new Set<string>();
    const cursor = store.index('end').openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item || total <= LIMITS[name].bytes && Number(item.key) >= now - LIMITS[name].age) {
        bytes.put(total, name);
        if (name === 'chunks') {
          const sessions = tx.objectStore('sessions');
          for (const id of pruned) repairBounds(store, sessions, id);
          if (!pruned.has(segment.session)) {
            const request = sessions.get(segment.session);
            request.onsuccess = () => {
              const start = (request.result as SessionBounds | undefined)?.start ?? segment.start;
              sessions.put({ coin: segment.coin, session: segment.session, start, end: segment.end } satisfies SessionBounds);
            };
          }
        }
        return;
      }
      const removed = item.value as Segment;
      total -= removed.bytes;
      pruned.add(removed.session);
      item.delete();
      item.continue();
    };
  };
}

async function write(chunk: CaptureChunk) {
  const hasStudy = chunk.samples.length > 0;
  const tx = (await database()).transaction(hasStudy ? ['chunks', 'study', 'bytes', 'sessions'] : ['chunks', 'bytes', 'sessions'], 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Capture transaction aborted'));
  });
  const { coin, session, number, start, end } = chunk;
  const pack = (value: unknown): Segment => {
    const payload = JSON.stringify(value, (_key, item) => item instanceof Map ? { $map: [...item] } : item);
    return { coin, session, number, start, end, bytes: payloadBytes(payload) + ENVELOPE_BYTES, payload };
  };
  put(tx, 'chunks', pack(chunk.events), end);
  if (hasStudy) put(tx, 'study', pack(chunk.samples), end);
  return done;
}

interface Recording {
  session: string;
  number: number;
  events: CaptureEvent[];
  samples: StudySample[];
  started: number;
  lastAt: number;
  checkpointAt: number;
}

export class MarketRecorder {
  private recording: Recording | null = null;
  private pending: CaptureChunk[] = [];
  private buffered = 0;
  private inFlight: Promise<void> | null = null;
  readonly health: CaptureHealth = { state: typeof indexedDB === 'undefined' ? 'unavailable' : 'ready',
    recording: false, retainedMs: 0, events: 0, rejected: 0, duplicates: 0, late: 0, unlinked: 0, gaps: 0 };

  readonly loaded: Promise<void>;

  constructor(private coin: Coin) {
    this.loaded = typeof indexedDB === 'undefined' ? Promise.resolve()
      : this.refreshSpan().catch(() => {});
  }

  setRecording(on: boolean) {
    if (on === this.health.recording) return;
    if (on) {
      if (this.health.state !== 'ready') return;
      this.recording = { session: globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + '-' + Math.random(),
        number: 0, events: [], samples: [], started: Infinity, lastAt: -Infinity, checkpointAt: -Infinity };
    } else {
      this.flush();
      this.recording = null;
    }
    this.health.recording = on;
  }

  record(event: CaptureEvent) {
    if (event.kind === 'rejected') {
      this.health.rejected++;
      if (event.reason === 'duplicate') this.health.duplicates++;
      if (event.reason === 'late') this.health.late++;
      if (event.reason === 'unlinked') this.health.unlinked++;
    }
    if (event.kind === 'boundary') this.health.gaps++;
    const recording = this.recording;
    if (!recording) return;
    if (this.buffered >= 30_000) {
      this.health.state = 'overflow';
      this.setRecording(false);
      return;
    }
    const at = Math.max(event.at, recording.lastAt);
    recording.lastAt = at;
    recording.started = Math.min(recording.started, at);
    recording.events.push(at === event.at ? event : { ...event, at });
    this.buffered++;
    if (recording.events.length >= 2_000) this.flush();
  }

  checkpoint(now: number, books: () => Extract<CaptureEvent, { kind: 'checkpoint' }>['books'],
      rounded?: () => NonNullable<Extract<CaptureEvent, { kind: 'checkpoint' }>['rounded']>) {
    const recording = this.recording;
    if (!recording || now - recording.checkpointAt < CHECKPOINT_MS) return;
    recording.checkpointAt = now;
    this.record({ at: now, kind: 'checkpoint', books: books(), rounded: rounded?.() });
  }

  sample(sample: StudySample) {
    const recording = this.recording;
    if (recording && sample.at >= recording.started + 3_000) recording.samples.push(sample);
  }

  flush() {
    const recording = this.recording;
    if (recording?.events.length) {
      const { events, samples } = recording;
      const start = events[0]!.at, end = events.at(-1)!.at;
      this.pending.push({ coin: this.coin, session: recording.session, number: recording.number++, start, end, events, samples });
      recording.events = [];
      recording.samples = [];
    }
    this.writeNext();
  }

  private writeNext() {
    if (this.inFlight || !this.pending.length) return;
    const chunk = this.pending.shift()!;
    this.buffered -= chunk.events.length;
    this.inFlight = write(chunk).then(async () => {
      this.health.events += chunk.events.length;
      await this.refreshSpan();
    }).catch(() => {
      this.health.state = 'storage error';
      this.health.recording = false;
      this.recording = null;
      this.pending = [];
      this.buffered = 0;
    }).finally(() => {
      this.inFlight = null;
      this.writeNext();
    });
  }

  private async refreshSpan() {
    const ranges = await captureSessions(this.coin);
    let span = 0, end = -Infinity;
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      span += Math.max(0, range.end - Math.max(end, range.start));
      end = Math.max(end, range.end);
    }
    this.health.retainedMs = span;
  }

  async close() {
    this.setRecording(false);
    while (this.inFlight) await this.inFlight;
  }
}

async function readSegments(name: Store, key: 'coin' | 'sessionTime', range: IDBKeyRange,
    accept: (row: Segment) => boolean, direction: IDBCursorDirection = key === 'coin' ? 'prev' : 'next') {
  const store = (await database()).transaction(name).objectStore(name);
  return new Promise<void>((resolve, reject) => {
    const query = store.index(key).openCursor(range, direction);
    query.onerror = () => reject(query.error);
    query.onsuccess = () => {
      const item = query.result;
      if (!item || !accept(item.value as Segment)) { resolve(); return; }
      item.continue();
    };
  });
}

export async function captureSessions(coin: Coin) {
  const store = (await database()).transaction('sessions').objectStore('sessions');
  return new Promise<SessionBounds[]>((resolve, reject) => {
    const query = store.index('coin').getAll(coin);
    query.onerror = () => reject(query.error);
    query.onsuccess = () => resolve((query.result as SessionBounds[]).sort((a, b) => b.end - a.end));
  });
}

/** Count maps are stored as `{ $map: [[price, count], ...] }`; older captures hold a bare `{}` there, which the book ignores. */
function parseEvents(payload: string): CaptureEvent[] {
  return JSON.parse(payload, (_key, item) => item && typeof item === 'object' && Array.isArray((item as { $map?: unknown }).$map)
    ? new Map((item as { $map: [number, number][] }).$map) : item) as CaptureEvent[];
}

interface Anchor { end: number; number: number; index: number }

async function findAnchor(session: string, from: number, to: number): Promise<Anchor | undefined> {
  let anchor: Anchor | undefined, later: Anchor | undefined;
  await readSegments('chunks', 'sessionTime', IDBKeyRange.bound([session, Math.max(0, from)], [session, Infinity]), segment => {
    if (segment.start > to) return false;
    const data = parseEvents(segment.payload);
    for (const [index, event] of data.entries()) {
      if (event.at > to) break;
      if (event.kind !== 'checkpoint') continue;
      const candidate = { end: segment.end, number: segment.number, index };
      if (event.at <= from) anchor = candidate;
      else later ??= candidate;
    }
    return segment.end <= from || !anchor && !later;
  });
  if (anchor) return anchor;
  await readSegments('chunks', 'sessionTime', IDBKeyRange.bound([session, 0], [session, Math.max(0, from)]), segment => {
    const data = parseEvents(segment.payload);
    for (let index = data.length - 1; index >= 0; index--) {
      if (data[index]!.kind === 'checkpoint') {
        anchor = { end: segment.end, number: segment.number, index };
        return false;
      }
    }
    return true;
  }, 'prev');
  return anchor ?? later;
}

export async function readCapture(session: string, from: number, to: number) {
  const events: CaptureEvent[] = [];
  let bytes = 0, limited = false, started = false;
  const maxBytes = 16 * MIB;
  const anchor = await findAnchor(session, from, to);
  if (!anchor) return { events, limited };
  await readSegments('chunks', 'sessionTime', IDBKeyRange.bound([session, anchor.end], [session, Infinity]), segment => {
    if (segment.number < anchor.number) return true;
    if (segment.start > to) return false;
    if (bytes >= maxBytes) { limited = true; return false; }
    const data = parseEvents(segment.payload);
    if (segment.end >= from) bytes += segment.bytes;
    const start = segment.number === anchor.number ? anchor.index : started ? 0 : data.findIndex(event => event.kind === 'checkpoint');
    if (start < 0) return true;
    started = true;
    for (let i = start; i < data.length && data[i]!.at <= to; i++) events.push(data[i]!);
    return true;
  });
  return { events, limited };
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
