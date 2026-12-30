/** The small database of the push's own records (pushParents.ts, pushLate.ts). A failed read or write is never fatal. */
const DB_NAME = 'bwx-push-passes';
const STORE = 'kv';
let opened: Promise<IDBDatabase | undefined> | undefined;
const db = (): Promise<IDBDatabase | undefined> =>
  (opened ??= new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(undefined);
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  }).then((d) => {
    if (!d) opened = undefined; // asked again next time, not given up on for the rest of the session
    return d;
  }));
/** Whether this browser has a database at all, and it opens (true when there is none to open). */
export const passStoreOpens = async () => typeof indexedDB === 'undefined' || !!(await db());
export const passTx = async <T>(
  mode: IDBTransactionMode,
  body: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> => {
  const d = await db();
  if (!d) return undefined;
  return await new Promise<T | undefined>((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = body(t.objectStore(STORE));
    t.oncomplete = () => resolve(req.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
};
