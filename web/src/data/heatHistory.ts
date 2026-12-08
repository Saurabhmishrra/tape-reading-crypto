import type { Coin, GridColumn } from '../types';

export const DEPTH_HISTORY_MS = 30 * 60_000;
type Sample = { coin: Coin; column: GridColumn };

/** A short chart cache of observed depth, separate from the opt-in Replay recording. */
export class HeatHistory {
  private db: Promise<IDBDatabase>;

  constructor(factory: IDBFactory = indexedDB) {
    this.db = new Promise((resolve, reject) => {
      const request = factory.open('trc-heat-history', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('samples', { keyPath: ['coin', 'column.t'] });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async read(coin: Coin, now = Date.now()) {
    const rows = await this.run<Sample[]>('readonly', store =>
      store.getAll(IDBKeyRange.bound([coin, now - DEPTH_HISTORY_MS], [coin, now])));
    return rows.map(row => row.column);
  }

  async save(coin: Coin, column: GridColumn) {
    await this.run('readwrite', store => {
      store.delete(IDBKeyRange.bound([coin, 0], [coin, column.t - DEPTH_HISTORY_MS], false, true));
      return store.put({ coin, column } satisfies Sample);
    });
  }

  private async run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await this.db;
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction('samples', mode);
      const request = operation(tx.objectStore('samples'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  }
}
