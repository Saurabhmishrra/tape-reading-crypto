import type { EpisodeRow } from '../types';

export class DeviceStorage {
  private db: Promise<IDBDatabase>;

  constructor(factory: IDBFactory = indexedDB) {
    this.db = new Promise((resolve, reject) => {
      const connection = factory.open('trc-device', 1);
      connection.onupgradeneeded = () => {
        const store = connection.result.createObjectStore('episodes', { keyPath: 'id' });
        store.createIndex('close_ms', 'close_ms');
      };
      connection.onsuccess = () => resolve(connection.result);
      connection.onerror = () => reject(connection.error);
    });
  }

  private async withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => T) {
    const db = await this.db;
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction('episodes', mode);
      const result = action(tx.objectStore('episodes'));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  put(row: EpisodeRow) { return this.putMany([row]); }
  putMany(rows: EpisodeRow[]) {
    return this.withStore('readwrite', store => { for (const row of rows) store.put(row); });
  }

  async all() {
    const result = await this.withStore('readonly', store => store.getAll());
    return result.result as EpisodeRow[];
  }

  prune(olderThanMs: number) {
    return this.withStore('readwrite', store => {
      const request = store.index('close_ms').openCursor(IDBKeyRange.upperBound(olderThanMs, true));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
    });
  }
}
