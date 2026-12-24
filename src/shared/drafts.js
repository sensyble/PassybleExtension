// A form of the popup that was closed before Save: kept 10 minutes for its tab, so a click beside the popup loses nothing.
//
// What was typed is written nowhere in plain text. The popup itself seals it (AES-GCM) before it leaves the page:
// the sealed text goes to chrome.storage.session (memory only, gone with the browser, closed to content scripts), its
// key, which no script can read out, to this extension's IndexedDB. Neither says anything without the other, and
// both outlive an idle service worker, which never sees the text: no message carries it. The background only
// deletes (tab closed, 10 minutes over, sign-out, browser start).
import { b64urlDecode, b64urlEncode } from './b64url.js';

export const DRAFT_TTL_MS = 10 * 60_000;
export const DRAFT_ALARM = 'passyble-drafts';
const PREFIX = 'passFormDraft:';
const DB_NAME = 'passyble-draft-keys';
const STORE = 'keys';
const MAX_CHARS = 200_000;

const done = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

/** Where the keys are: one per draft, not extractable. */
function indexedDbKeys(idb = globalThis.indexedDB) {
  let opening = null;
  const open = () => {
    opening ??= (() => {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
      return done(req);
    })().catch((err) => { opening = null; throw err; });
    return opening;
  };
  const run = async (mode, fn) => done(fn((await open()).transaction(STORE, mode).objectStore(STORE)));
  return {
    get: (id) => run('readonly', (s) => s.get(id)),
    put: (id, key) => run('readwrite', (s) => s.put(key, id)),
    delete: (id) => run('readwrite', (s) => s.delete(id)),
    clear: () => run('readwrite', (s) => s.clear()),
  };
}

export function createDrafts({ ext, keys = null, subtle = globalThis.crypto?.subtle, now = Date.now } = {}) {
  const session = ext?.storage?.session;
  const store = keys ?? (globalThis.indexedDB ? indexedDbKeys() : null);
  const usable = !!(session?.get && store && subtle);
  // One after the other: a late save must not bring back a draft that was just dropped.
  let queue = Promise.resolve();
  const inTurn = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const nameOf = (tabId) => `${PREFIX}${Number(tabId)}`;
  const expired = (d) => !d || !(Number(d.at) <= now()) || now() - Number(d.at) >= DRAFT_TTL_MS;
  const bound = (name, d) => new TextEncoder().encode(JSON.stringify([name, d.at, d.kind, d.fresh, d.vault, d.origin]));

  async function remove(name) {
    await session.remove(name);
    await store.delete(name);
  }

  async function read(tabId) {
    const name = nameOf(tabId);
    const d = (await session.get(name))?.[name];
    if (!d) return null;
    if (expired(d)) { await remove(name); return null; }
    return d;
  }

  /** `kind`, `vault` and `origin` say where the form belongs, `fresh` that it is a new item; `data` is what was typed. */
  function save(tabId, { kind, fresh = false, vault, origin = '', data }) {
    if (!usable) return Promise.resolve(false);
    const text = JSON.stringify(data);
    if (text.length > MAX_CHARS) return Promise.resolve(false);
    return inTurn(async () => {
      const name = nameOf(tabId);
      let key = await store.get(name);
      if (!key || !(await read(tabId))) {
        key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        await store.put(name, key);
      }
      const d = { at: now(), kind, fresh, vault, origin };
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bound(name, d) }, key, new TextEncoder().encode(text));
      await session.set({ [name]: { ...d, iv: b64urlEncode(iv), sealed: b64urlEncode(new Uint8Array(sealed)) } });
      await ext.alarms?.create?.(DRAFT_ALARM, { when: d.at + DRAFT_TTL_MS });
      return true;
    });
  }

  /** What is known without opening it, or null. */
  function peek(tabId) {
    if (!usable) return Promise.resolve(null);
    return inTurn(async () => {
      const d = await read(tabId);
      return d ? { kind: d.kind, fresh: d.fresh === true, vault: d.vault, origin: d.origin } : null;
    });
  }

  function open(tabId) {
    if (!usable) return Promise.resolve(null);
    return inTurn(async () => {
      const name = nameOf(tabId);
      const d = await read(tabId);
      if (!d) return null;
      try {
        const key = await store.get(name);
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64urlDecode(d.iv), additionalData: bound(name, d) }, key, b64urlDecode(d.sealed));
        return { kind: d.kind, vault: d.vault, origin: d.origin, data: JSON.parse(new TextDecoder().decode(plain)) };
      } catch {
        await remove(name); // its key is gone, or it isn't what was saved
        return null;
      }
    });
  }

  const drop = (tabId) => (usable ? inTurn(() => remove(nameOf(tabId))) : Promise.resolve());

  function dropAll() {
    if (!usable) return Promise.resolve();
    return inTurn(async () => {
      const names = Object.keys((await session.get(null)) || {}).filter((k) => k.startsWith(PREFIX));
      if (names.length) await session.remove(names);
      await store.clear();
    });
  }

  function dropExpired() {
    if (!usable) return Promise.resolve();
    return inTurn(async () => {
      let next = 0;
      for (const [name, d] of Object.entries((await session.get(null)) || {})) {
        if (!name.startsWith(PREFIX)) continue;
        if (expired(d)) await remove(name);
        else next = next ? Math.min(next, d.at) : d.at;
      }
      if (next) await ext.alarms?.create?.(DRAFT_ALARM, { when: next + DRAFT_TTL_MS });
    });
  }

  return { usable, save, peek, open, drop, dropAll, dropExpired };
}
