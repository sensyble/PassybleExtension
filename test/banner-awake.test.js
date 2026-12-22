// While a save banner is open the content script keeps the background's service worker (and the login that waits in its
// memory) alive; the messages stop with the banner.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { dispatchTrusted } from './helpers/dom.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com/', pretendToBeVisual: true });
const w = dom.window;
after(() => w.close());
const roots = [];
const attachShadow = w.Element.prototype.attachShadow;
w.Element.prototype.attachShadow = function (init) { const r = attachShadow.call(this, init); roots.push(r); return r; };

const sent = [];
const every = new Map();
const realSetInterval = globalThis.setInterval;
Object.assign(globalThis, { window: w, document: w.document, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w) });
globalThis.chrome = { runtime: { id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`, sendMessage: async (m) => { sent.push(m.type); return { ok: true, result: {} }; } } };
let nextId = 1;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  if (ms !== 20_000) return realSetInterval(fn, ms, ...rest);
  every.set(nextId, fn);
  return nextId++;
};
globalThis.clearInterval = (id) => { if (!every.delete(id)) realClearInterval(id); };
const { showSaveBanner, showCrossBanner } = await import('../src/content/banner.js');

const pings = () => sent.filter((t) => t === 'banner.open').length;

test('the save banner and the cross card keep the background awake until they close', async () => {
  const banner = showSaveBanner({ mode: 'save', host: 'example.com', username: 'alice', onSave: async () => ({}), onDismiss() {} });
  assert.equal(every.size, 1);
  for (const fn of every.values()) fn();
  assert.equal(pings(), 1);
  banner.close();
  assert.equal(every.size, 0);

  showCrossBanner({ host: 'example.com', site: 'example.org', onAdd: async () => ({}), onCopy: async () => ({}), onDismiss() {} });
  assert.equal(every.size, 1);
  const root = roots.findLast((r) => r.querySelector('.cross-actions'));
  await dispatchTrusted(root.querySelector('.icon-btn.x'), new w.MouseEvent('click', { bubbles: true, composed: true, button: 0 }));
  assert.equal(every.size, 0, 'Not now ends it');
});
