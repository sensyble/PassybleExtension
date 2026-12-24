// The real popup (popup.html + popup.js) in jsdom for tests: a fake background answers its messages. Demo data only.
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

export const ok = (result) => ({ ok: true, result });
export const fail = (code, message = code) => ({ ok: false, error: { code, message } });
export const flush = async (n = 14) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let instance = 0;
const realSetInterval = globalThis.setInterval;

// The modules keep the first `chrome` they see (shared/api.js), so there is one, and it speaks to the page opened last.
let page = null;
const CHROME = {
  runtime: {
    id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`,
    sendMessage: async (msg) => { page.sent.push(structuredClone(msg)); return (await page.answer(msg)) ?? ok(null); },
    onMessage: { addListener: (fn) => { page.listeners.push(fn); } }, openOptionsPage: () => {},
    connect: () => { const gone = []; page.ports.push(gone); return { onMessage: { addListener: () => {} }, onDisconnect: { addListener: (fn) => gone.push(fn) } }; },
  },
  tabs: { query: async () => [page.tab], create: async (o) => { page.state.tabs.push(o); return { id: 9 }; }, captureVisibleTab: async () => page.state.shot },
  storage: {
    local: { get: async (key) => (typeof key === 'string' && key in page.store ? { [key]: page.store[key] } : {}),
      set: async (obj) => { Object.assign(page.store, obj); }, remove: async (key) => { delete page.store[key]; } },
    sync: { get: async () => ({}), set: async () => {} },
    get session() { return page?.session; },
  },
};

/**
 * `answer(msg)`: the background's answer, or undefined for `{ ok: true, result: null }`. Returns the page's helpers:
 * `session` (session-area.js) is what outlives the page: give it to the next one to open the popup again.
 * `sent` (every message), `tell(msg)` (a message from the background), `closePage()` (what closing the popup does).
 */
export async function openPopup(answer, { url = 'https://example.com/login', store = {}, tab = {}, session = undefined } = {}) {
  const html = readFileSync(new URL('../../src/popup/popup.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://extension.test/', pretendToBeVisual: true });
  const { document } = dom.window;
  const sent = [];
  const listeners = [];
  const state = { closed: false, clipboard: [], tabs: [], shot: 'data:image/png;base64,AAAA' };
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = { close: () => { state.closed = true; } };
  globalThis.setInterval = (fn, ms) => { const t = realSetInterval(fn, ms); t.unref?.(); return t; };
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (text) => { state.clipboard.push(text); } } }, configurable: true });
  const ports = []; // for each connection to the background: what it calls when that ends
  page = { sent, answer, listeners, ports, store, state, session, tab: { id: 1, windowId: 7, url, ...tab } };
  globalThis.chrome = CHROME;
  await import(`../../src/popup/popup.js?helper=${++instance}`);
  await flush();
  const $ = (id) => document.getElementById(id);
  const type = (id, text) => { $(id).value = text; $(id).dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  return {
    $, document, dom, sent, ports, store, state, type,
    of: (kind) => sent.filter((m) => m.type === kind),
    view: () => [...document.querySelectorAll('.view')].find((v) => !v.hidden)?.id.replace('view-', ''),
    snack: () => $('snack').textContent,
    key: (key, extra = {}) => document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })),
    tell: async (msg) => { for (const fn of listeners) fn(msg); await flush(); },
    search: async (text) => { type('search', text); await wait(280); await flush(); },
    menu: (id) => { $('menu-btn').click(); const found = $(id); if (!found) $('menu-btn').click(); return found; },
    filter: async (kind) => { $('filter').click(); $(`type-${kind}`).click(); await flush(); },
    closePage: () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); },
  };
}

/** A state of an unlocked vault in the Passyble app, everything on. */
export const STATE = Object.freeze({ url: 'https://example.com/login', supported: true, locked: false, pending_otp: null, items: [], can_edit: true,
  can_search: true, can_cards: true, can_identities: true, can_notes: true, can_note_list: true, can_typed: true, can_favorites: true,
  can_unlock_inline: true, vaults: [] });

/** Answers from a table `{ type: result | (msg) => answer }` (a function's return is the whole answer). */
export const answers = (table, state = STATE) => (msg) => {
  const own = table[msg.type];
  if (typeof own === 'function') return own(msg);
  if (own !== undefined) return ok(own);
  if (msg.type === 'popup.state') return ok(state);
  return ok(null);
};
