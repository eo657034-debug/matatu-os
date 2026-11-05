export interface QueuedBreadcrumb {
  clientEventId: string;
  latitude: number;
  longitude: number;
  accuracyM?: number;
  recordedAt: string;
}

interface StoredBreadcrumb extends QueuedBreadcrumb {
  tripId: string;
  queuedAt: number;
}

const DB_NAME = "matatu-driver-gps";
const DB_VERSION = 1;
const STORE = "breadcrumbs";
const MAX_PER_TRIP = 500;
const BATCH_SIZE = 100;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db.objectStoreNames.contains(STORE)) return;
        const store = db.createObjectStore(STORE, { keyPath: "clientEventId" });
        store.createIndex("tripId", "tripId");
        store.createIndex("tripQueuedAt", ["tripId", "queuedAt"]);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  }
  return dbPromise;
}

function tripRange(tripId: string) {
  return IDBKeyRange.bound([tripId, 0], [tripId, Number.MAX_SAFE_INTEGER]);
}

export async function enqueueBreadcrumb(tripId: string, breadcrumb: QueuedBreadcrumb): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      const store = transaction.objectStore(STORE);
      store.put({ ...breadcrumb, tripId, queuedAt: Date.now() } satisfies StoredBreadcrumb);
      const countRequest = store.index("tripId").count(IDBKeyRange.only(tripId));
      countRequest.onsuccess = () => {
        let excess = countRequest.result - MAX_PER_TRIP;
        if (excess <= 0) return;
        const cursorRequest = store.index("tripQueuedAt").openCursor(tripRange(tripId));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor || excess <= 0) return;
          cursor.delete();
          excess -= 1;
          cursor.continue();
        };
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // IndexedDB can be unavailable in private or restricted browser contexts.
  }
}

export async function listQueued(tripId: string, limit = BATCH_SIZE): Promise<QueuedBreadcrumb[]> {
  const db = await openDb();
  if (!db) return [];
  try {
    return await new Promise<QueuedBreadcrumb[]>((resolve, reject) => {
      const items: QueuedBreadcrumb[] = [];
      const transaction = db.transaction(STORE, "readonly");
      const cursorRequest = transaction.objectStore(STORE).index("tripQueuedAt").openCursor(tripRange(tripId));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor || items.length >= limit) {
          resolve(items);
          return;
        }
        const stored = cursor.value as StoredBreadcrumb;
        items.push({
          clientEventId: stored.clientEventId,
          latitude: stored.latitude,
          longitude: stored.longitude,
          ...(stored.accuracyM !== undefined ? { accuracyM: stored.accuracyM } : {}),
          recordedAt: stored.recordedAt
        });
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(cursorRequest.error);
    });
  } catch {
    return [];
  }
}

export async function countQueued(tripId: string): Promise<number> {
  const db = await openDb();
  if (!db) return 0;
  try {
    return await new Promise<number>((resolve, reject) => {
      const transaction = db.transaction(STORE, "readonly");
      const request = transaction.objectStore(STORE).index("tripId").count(IDBKeyRange.only(tripId));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return 0;
  }
}

export async function removeQueued(clientEventIds: string[]): Promise<void> {
  if (!clientEventIds.length) return;
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      const store = transaction.objectStore(STORE);
      for (const clientEventId of clientEventIds) store.delete(clientEventId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Leave the points queued; they will be retried on the next sync.
  }
}

export async function purgeTripQueue(tripId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      const request = transaction.objectStore(STORE).index("tripId").openKeyCursor(IDBKeyRange.only(tripId));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        transaction.objectStore(STORE).delete(cursor.primaryKey);
        cursor.continue();
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Nothing left to do if the store is unavailable.
  }
}

/**
 * Uploads queued points in bounded batches. `send` must throw when the upload
 * fails so the remaining points stay durable until the next attempt.
 */
export async function flushQueue(tripId: string, send: (items: QueuedBreadcrumb[]) => Promise<void>): Promise<{ sent: number; remaining: number }> {
  let sent = 0;
  for (let batch = 0; batch < 5; batch += 1) {
    const items = await listQueued(tripId);
    if (!items.length) break;
    try {
      await send(items);
    } catch {
      break;
    }
    await removeQueued(items.map(item => item.clientEventId));
    sent += items.length;
    if (items.length < BATCH_SIZE) break;
  }
  return { sent, remaining: await countQueued(tripId) };
}
