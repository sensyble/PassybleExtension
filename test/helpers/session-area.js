// chrome.storage.session and the little of IndexedDB the extension uses, in memory. Both outlive a page.
export function sessionArea(data = {}) {
  return {
    data,
    get: async (key) => (key === null || key === undefined ? { ...data } : key in data ? { [key]: structuredClone(data[key]) } : {}),
    set: async (obj) => { Object.assign(data, structuredClone(obj)); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
    setAccessLevel: async () => {},
  };
}

export function fakeIndexedDb() {
  const stores = new Map(); // by store name: one database is enough here
  const storeOf = (name) => { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); };
  const answer = (result) => { const req = { result }; queueMicrotask(() => req.onsuccess?.()); return req; };
  const db = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore: storeOf,
    transaction: (name) => {
      const tx = { objectStore: () => {
        const s = storeOf([].concat(name)[0]);
        return { get: (k) => answer(s.get(k)), getAll: () => answer([...s.values()]), put: (v, k) => { s.set(k, v); return answer(k); },
          delete: (k) => { s.delete(k); return answer(); }, clear: () => { s.clear(); return answer(); } };
      } };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
    close: () => {},
  };
  return {
    stores,
    open: () => { const req = { result: db }; queueMicrotask(() => { req.onupgradeneeded?.(); req.onsuccess?.(); }); return req; },
  };
}
