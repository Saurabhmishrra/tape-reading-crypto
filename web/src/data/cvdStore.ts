import { CvdSeries } from './cvd';

/** One IndexedDB record per coin ('trc-cvd'). Every failure, including no IndexedDB, reads as "nothing saved". */
let db: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!db) {
    db = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('No IndexedDB')); return; }
      const request = indexedDB.open('trc-cvd', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('series', { keyPath: 'coin' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.catch(() => { db = null; }); // try again next time
  }
  return db;
}

export async function loadCvd(coin: string): Promise<CvdSeries | null> {
  try {
    const database = await open();
    const row = await new Promise<{ data: unknown } | undefined>((resolve, reject) => {
      const request = database.transaction('series', 'readonly').objectStore('series').get(coin);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return row ? CvdSeries.fromJSON(row.data) : null;
  } catch { return null; }
}

export async function saveCvd(coin: string, s: CvdSeries): Promise<void> {
  try {
    const database = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction('series', 'readwrite');
      tx.objectStore('series').put({ coin, data: JSON.parse(JSON.stringify(s.toJSON())) });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch { /* best effort */ }
}
