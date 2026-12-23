// The browser's copies of shared vault files in IndexedDB, keyed by server path (`dirty`: not uploaded yet).
// Nothing decrypted is stored, and content scripts can't reach this database.

/** One object store of records keyed by `keyPath`, in a database of its own. */
export function idbStore(dbName, name, keyPath, idb = globalThis.indexedDB) {
  let opened = null;
  const db = () => {
    opened ??= new Promise((resolve, reject) => {
      const req = idb.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath });
      };
      req.onsuccess = () => { req.result.onversionchange = () => { req.result.close(); opened = null; }; resolve(req.result); };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB is blocked'));
    });
    opened.catch(() => { opened = null; });
    return opened;
  };
  const run = async (mode, fn) => {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(name, mode);
      const req = fn(tx.objectStore(name));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll()).then((v) => v || []),
    put: (rec) => run('readwrite', (s) => s.put(rec)),
    remove: (key) => run('readwrite', (s) => s.delete(key)),
    clear: () => run('readwrite', (s) => s.clear()),
  };
}

export function memoryStore(keyPath) {
  const recs = new Map();
  return {
    all: async () => [...recs.values()].map((r) => structuredClone(r)),
    put: async (rec) => { recs.set(rec[keyPath], structuredClone(rec)); },
    remove: async (key) => { recs.delete(key); },
    clear: async () => { recs.clear(); },
  };
}

export function memoryTeamsStore() {
  return memoryStore('path');
}

export function defaultTeamsStore() {
  return globalThis.indexedDB ? idbStore('passyble-teams', 'shared', 'path') : memoryTeamsStore();
}

/** Files of shared vaults with changes that couldn't be added to the current ones (`browser-teams.js`, `keepFile`). */
export function defaultKeptStore() {
  return globalThis.indexedDB ? idbStore('passyble-teams-kept', 'files', 'id') : memoryStore('id');
}
