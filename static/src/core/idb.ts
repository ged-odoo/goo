// The browser-side cache of fetched data (PR info, review status, mergebot state,
// branch snapshots, task stages): one IndexedDB object store, key -> a structured-
// cloneable value. Screens paint from it at once on load, then revalidate and write
// the fresh result back (stale-while-revalidate). Every call degrades to "nothing
// cached" when IndexedDB is unavailable or fails: the data is only a head start.

const DB_NAME = "goo";
const STORE = "cache";

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

async function run<T>(
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest,
): Promise<T | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const req = op(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

// stores a plain JSON copy: values read off reactive state can be proxies, which
// IndexedDB can't clone
export async function cachePut(key: string, value: unknown): Promise<void> {
  const copy: unknown = JSON.parse(JSON.stringify(value));
  await run("readwrite", (s) => s.put(copy, key));
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  return run<T>("readonly", (s) => s.get(key));
}
