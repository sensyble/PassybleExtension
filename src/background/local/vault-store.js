// The browser vault's file in the extension's IndexedDB: one record per vault id with the encrypted file as
// the apps write it and `prev`, the copy before the last save (from `prevAt`). A file that didn't open is marked
// `damaged: { at, kind }` (`at`: its updatedAt); when another copy takes its place it moves to `aside`. Nothing decrypted is ever stored, and content
// scripts (which run in the page's origin) can't reach this database. `drafts` is the sealed file of unsaved changes
// and recently generated passwords (always written in one transaction with the vault file it belongs to), `draftsBad`
// one that couldn't be read: `{ file, at }`. A record with `source: 'drive'` comes
// from the builds that synced Google Drive themselves and still opens.

const DB_NAME = 'passyble';
const DB_VERSION = 1;

/** Whether the record's current file is one that didn't open. */
export function isDamaged(rec) {
  return !!rec?.file && !!rec.damaged && rec.damaged.at === (rec.updatedAt ?? 0);
}

/** Both files of a record that didn't open, as `aside` entries (newest first). */
function filesAside(rec) {
  const out = [];
  if (rec?.file) out.push({ file: rec.file, at: rec.updatedAt ?? 0 });
  if (rec?.prev) out.push({ file: rec.prev, at: rec.prevAt ?? 0 });
  return out;
}

/** The record after a save of `file`. A damaged file and its earlier copy are never overwritten: they move to `aside`. */
function written(old, id, file, now, fields) {
  if (!old) return { createdAt: now, backedUpAt: 0, ...fields, id, file, prev: null, prevAt: 0, updatedAt: now };
  const rec = { ...old, ...fields, id, prev: old.file ?? null, prevAt: old.file ? old.updatedAt ?? 0 : 0, file, updatedAt: now };
  if (isDamaged(old)) Object.assign(rec, { prev: null, prevAt: 0, damaged: null, aside: [...filesAside(old), ...(old.aside || [])] });
  return rec;
}

/** `rec` with what `drafts` (`{ file?, bad? }`) says: bytes to keep, an empty array to delete, nothing to leave alone. */
function withDrafts(rec, drafts, now) {
  const { file, bad } = drafts || {};
  if (file) rec.drafts = file.length ? file : null;
  if (bad) rec.draftsBad = bad.length ? { file: bad, at: now } : null;
  return rec;
}

/** The record with its earlier copy in use again and the file that didn't open kept in `aside`. */
function restored(old, now) {
  if (!old?.prev) return null;
  return { ...old, file: old.prev, updatedAt: old.prevAt || now, prev: null, prevAt: 0, damaged: null,
    aside: [{ file: old.file, at: old.updatedAt ?? 0 }, ...(old.aside || [])] };
}

export function idbVaultStore(idb = globalThis.indexedDB) {
  let opened = null;
  const db = () => {
    opened ??= new Promise((resolve, reject) => {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('vaults')) d.createObjectStore('vaults', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const d = req.result;
        // A newer version wants the database: let it, and reopen next time.
        d.onversionchange = () => { d.close(); opened = null; };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB is blocked'));
    });
    opened.catch(() => { opened = null; });
    return opened;
  };
  const run = async (stores, mode, fn) => {
    const d = await db();
    return new Promise((resolve, reject) => {
      // A write is answered only once it is on disk: "relaxed" durability could report a save the user was
      // told about before it is flushed. One transaction per write keeps the file, `prev` and the pointer together.
      const tx = mode === 'readwrite' ? d.transaction(stores, mode, { durability: 'strict' }) : d.transaction(stores, mode);
      let out;
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      const get = (store, key) => new Promise((res, rej) => {
        const r = tx.objectStore(store).get(key);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      Promise.resolve(fn({ tx, get, store: (name) => tx.objectStore(name) })).then((v) => { out = v; }, (err) => {
        try { tx.abort(); } catch { /* finished */ }
        reject(err);
      });
    });
  };
  return storeApi({
    async active() {
      return run(['meta', 'vaults'], 'readonly', async ({ get }) => {
        const pointer = await get('meta', 'active');
        return pointer?.id ? normalize(await get('vaults', pointer.id)) : null;
      });
    },
    async write(id, file, now, fields, drafts) {
      return run(['meta', 'vaults'], 'readwrite', async ({ get, store }) => {
        const old = await get('vaults', id);
        if (!file && !old) return; // drafts of a vault that isn't stored (any more)
        store('vaults').put(withDrafts(file ? written(old, id, file, now, fields) : old, drafts, now));
        if (file) store('meta').put({ key: 'active', id });
      });
    },
    async restorePrevious(id, now) {
      return run(['vaults'], 'readwrite', async ({ get, store }) => {
        const rec = restored(await get('vaults', id), now);
        if (rec) store('vaults').put(rec);
        return !!rec;
      });
    },
    async adopt(from, to) {
      return run(['vaults'], 'readwrite', async ({ get, store }) => {
        const old = await get('vaults', from);
        const rec = await get('vaults', to);
        if (!old || !rec) return;
        store('vaults').put({ ...rec, aside: [...(rec.aside || []), ...filesAside(old), ...(old.aside || [])] });
        store('vaults').delete(from);
      });
    },
    async patch(id, fields) {
      return run(['vaults'], 'readwrite', async ({ get, store }) => {
        const old = await get('vaults', id);
        if (old) store('vaults').put({ ...old, ...fields, id });
      });
    },
    async remove(id) {
      return run(['meta', 'vaults'], 'readwrite', async ({ get, store }) => {
        store('vaults').delete(id);
        const pointer = await get('meta', 'active');
        if (pointer?.id === id) store('meta').delete('active');
      });
    },
  });
}

/** The same store in memory (tests, or a browser without IndexedDB). */
export function memoryVaultStore() {
  const vaults = new Map();
  let activeId = null;
  return storeApi({
    async active() { return activeId && vaults.has(activeId) ? normalize(structuredClone(vaults.get(activeId))) : null; },
    async write(id, file, now, fields, drafts) {
      const old = vaults.get(id);
      if (!file && !old) return;
      vaults.set(id, withDrafts(file ? written(old, id, file, now, fields) : { ...old }, drafts, now));
      if (file) activeId = id;
    },
    async restorePrevious(id, now) {
      const rec = restored(vaults.get(id), now);
      if (rec) vaults.set(id, rec);
      return !!rec;
    },
    async adopt(from, to) {
      const old = vaults.get(from);
      const rec = vaults.get(to);
      if (!old || !rec) return;
      vaults.set(to, { ...rec, aside: [...(rec.aside || []), ...filesAside(old), ...(old.aside || [])] });
      vaults.delete(from);
    },
    async patch(id, fields) { if (vaults.has(id)) vaults.set(id, { ...vaults.get(id), ...fields, id }); },
    async remove(id) { vaults.delete(id); if (activeId === id) activeId = null; },
  });
}

let sharedMemory = null;

/** IndexedDB, or one shared in-memory store where there is none (tests), so a reloaded background finds it. */
export function defaultVaultStore() {
  if (typeof globalThis.indexedDB?.open === 'function') return idbVaultStore();
  sharedMemory ??= memoryVaultStore();
  return sharedMemory;
}

function plain(fields) {
  const { file, prev, prevAt, aside, id, drafts, draftsBad, ...rest } = fields || {};
  return rest;
}

function normalize(rec) {
  if (!rec) return null;
  const bytes = (v) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : v ? new Uint8Array(v) : null);
  return { ...rec, file: bytes(rec.file), prev: bytes(rec.prev), drafts: bytes(rec.drafts),
    draftsBad: rec.draftsBad?.file ? { file: bytes(rec.draftsBad.file), at: Number(rec.draftsBad.at) || 0 } : null,
    aside: (Array.isArray(rec.aside) ? rec.aside : []).map((a) => ({ file: bytes(a?.file), at: Number(a?.at) || 0 })).filter((a) => a.file) };
}

function storeApi(impl) {
  return {
    load: () => impl.active(),
    /** `file` null: only `drafts` (`{ file?, bad? }`, see withDrafts) changed. Both are written in one transaction. */
    save: (id, file, now = Date.now(), fields = {}, drafts = null) => impl.write(id, file ? new Uint8Array(file) : null, now, plain(fields), drafts),
    update: (id, fields) => impl.patch(id, plain(fields)),
    /** Deletes the drafts file that couldn't be read. */
    forgetBadDrafts: (id) => impl.patch(id, { draftsBad: null }),
    remove: (id) => impl.remove(id),
    /** Puts the earlier copy back in use; false when there is none. */
    restorePrevious: (id, now = Date.now()) => impl.restorePrevious(id, now),
    /** Moves the files of vault `from`, which didn't open, to the `aside` of vault `to`. */
    adopt: (from, to) => impl.adopt(from, to),
  };
}
