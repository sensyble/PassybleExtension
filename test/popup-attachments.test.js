// Attached files in the popup's detail view (real popup.html + popup.js in jsdom): the feature gate, the list the
// app gives after asking, a chunked download saved through a link, not available with Retry, errors, the count only
// for the vault in this browser, and cancel when the view closes. Demo data only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { b64urlEncode } from '../src/shared/b64url.js';

let reply = () => ({ ok: true, result: null });
let instance = 0;
let sent = [];
let saved = [];

const ok = (result) => ({ ok: true, result });
const fail = (code, message = code) => ({ ok: false, error: { code, message } });
const HOME = { id: 'home', name: '', home: true, kind: 'personal', role: null, can_edit: true, can_reveal: true };
const LOGIN = { id: 'l1', title: 'GitHub', username: 'octo', vault_id: 'home', attachments: 1 };
const BYTES = Uint8Array.from({ length: 700000 }, (_, i) => (i * 13 + 5) % 256);
const FILES = [{ id: 'f1', name: 'scan.pdf', mime: 'application/pdf', size: BYTES.length, created: 1 }];
const TYPED = [{ id: 'b1', kind: 'bank_account', title: 'Savings', detail: 'Demo Bank', favorite: false, updated: 1, attachments: 1, vault_id: 'home' }];
const GET = { b1: { id: 'b1', kind: 'bank_account', title: 'Savings', detail: 'Demo Bank', urls: [], notes: '', favorite: false, updated: 1, attachments: 1,
  fields: [{ name: 'bank.bank_name', value: 'Demo Bank', secret: false }] } };
const STATE = { url: 'https://example.com/login', supported: true, locked: false, pending_otp: null, items: [LOGIN], can_edit: true,
  can_search: true, can_typed: true, can_attachments: true, vaults: [HOME] };

function agent({ state = STATE, extra = {} } = {}) {
  return (msg) => {
    sent.push(msg);
    if (Object.hasOwn(extra, msg.type)) return extra[msg.type](msg);
    switch (msg.type) {
      case 'popup.state': return ok(state);
      case 'popup.items': return ok({ items: TYPED, truncated: false, locked: false, vaults: [HOME] });
      case 'popup.item-get': return GET[msg.id] ? ok(GET[msg.id]) : fail('not_found');
      case 'popup.attachments': return ok({ item: msg.id, title: 'x', attachments: FILES });
      case 'popup.attachment-read': {
        const end = Math.min(BYTES.length, msg.offset + msg.length);
        return ok({ id: 'f1', offset: msg.offset, data: b64urlEncode(BYTES.subarray(msg.offset, end)), eof: end >= BYTES.length });
      }
      default: return ok(null);
    }
  };
}

const flush = async (n = 16) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function openPopup() {
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://extension.test/', pretendToBeVisual: true });
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = { close: () => {} };
  dom.window.HTMLAnchorElement.prototype.click = function click() { saved.push({ name: this.download, href: this.href }); };
  await import(`../src/popup/popup.js?instance=${++instance}`);
  await flush();
  return (id) => dom.window.document.getElementById(id);
}

async function openBank($) {
  document.getElementById('filter').click();
  document.getElementById('type-bank_account').click();
  await flush();
  $('typed-list').firstElementChild.querySelector('.item-main').click();
  await flush();
}

before(() => {
  globalThis.chrome = {
    runtime: { id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`, sendMessage: async (msg) => reply(msg),
      onMessage: { addListener: () => {} }, openOptionsPage: () => {} },
    tabs: { query: async () => [{ id: 1, windowId: 7, url: 'https://example.com/login' }], create: async () => ({ id: 9 }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), set: async () => {} } },
  };
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { const t = realSetInterval(fn, ms); t.unref?.(); return t; };
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => {} } }, configurable: true });
  globalThis.URL.createObjectURL = (blob) => { saved.push({ size: blob.size }); return 'blob:demo'; };
  globalThis.URL.revokeObjectURL = () => {};
});

function fresh(options) { sent = []; saved = []; reply = agent(options); }

test('with the feature, files are listed after Show files and a download reads chunks in order and saves the bytes', async () => {
  fresh();
  const $ = await openPopup();
  await openBank($);
  assert.ok($('ti-files'), 'the count shows');
  assert.ok(!sent.some((m) => m.type === 'popup.attachments'), 'the app is not asked until Show files');
  $('ti-files-show').click();
  await flush();
  const li = document.querySelector('#ti-file-list .ti-file');
  assert.match(li.textContent, /scan\.pdf/);
  assert.match(li.textContent, /684 KB/);
  li.querySelector('[data-act="download"]').click();
  await flush(40);
  const reads = sent.filter((m) => m.type === 'popup.attachment-read');
  assert.deepEqual(reads.map((m) => m.offset), [0, 524288]);
  assert.ok(reads.every((m) => m.id === 'b1' && m.file === 'f1' && m.length === 524288));
  assert.deepEqual(saved.find((s) => s.size !== undefined), { size: BYTES.length });
  assert.equal(saved.find((s) => s.name)?.name, 'scan.pdf');
  assert.match(li.querySelector('.ti-file-status').textContent, /Downloaded scan\.pdf/);
});

test('not available shows the message and Retry, and Retry downloads', async () => {
  let ready = false;
  fresh({ extra: { 'popup.attachment-read': (msg) => (ready
    ? ok({ offset: msg.offset, data: b64urlEncode(BYTES.subarray(0, 700000).subarray(msg.offset, Math.min(700000, msg.offset + msg.length))), eof: msg.offset + msg.length >= 700000 })
    : ok({ not_available: true, message: 'syncing' })) } });
  const $ = await openPopup();
  await openBank($);
  $('ti-files-show').click();
  await flush();
  const li = document.querySelector('#ti-file-list .ti-file');
  li.querySelector('[data-act="download"]').click();
  await flush(20);
  assert.match(li.querySelector('.ti-file-status').textContent, /File not available yet/);
  const retry = li.querySelector('[data-act="retry"]');
  assert.equal(retry.hidden, false);
  ready = true;
  retry.click();
  await flush(40);
  assert.ok(saved.some((s) => s.name === 'scan.pdf'));
  assert.equal(retry.hidden, true);
});

test('an app error shows the friendly message and no file is saved', async () => {
  fresh({ extra: { 'popup.attachment-read': () => fail('fill_only') } });
  const $ = await openPopup();
  await openBank($);
  $('ti-files-show').click();
  await flush();
  document.querySelector('#ti-file-list [data-act="download"]').click();
  await flush(20);
  assert.equal(saved.length, 0);
  assert.ok($('snack').textContent.length > 0);
});

test('a list the user declines shows the error and no list', async () => {
  fresh({ extra: { 'popup.attachments': () => fail('cancelled') } });
  const $ = await openPopup();
  await openBank($);
  $('ti-files-show').click();
  await flush();
  assert.equal(document.getElementById('ti-file-list'), null);
  assert.ok($('ti-files-show'), 'the button stays');
});

test('without the attachments feature the count shows but nothing can be listed', async () => {
  fresh({ state: { ...STATE, can_attachments: false } });
  const $ = await openPopup();
  await openBank($);
  assert.ok($('ti-files'));
  assert.equal(document.getElementById('ti-files-show'), null);
});

test('the vault in this browser shows the count and a note, never a download', async () => {
  fresh({ state: { ...STATE, browser: true, can_typed_edit: true } });
  const $ = await openPopup();
  await openBank($);
  assert.ok($('ti-files'));
  assert.equal(document.getElementById('ti-files-show'), null);
  assert.match($('ti-files-note').textContent, /count only/);
});

test('closing the view cancels a download on its way and keeps nothing', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  fresh({ extra: { 'popup.attachment-read': async (msg) => { await gate; return ok({ offset: msg.offset, data: b64urlEncode(BYTES.subarray(msg.offset, msg.offset + msg.length)), eof: false }); } } });
  const $ = await openPopup();
  await openBank($);
  $('ti-files-show').click();
  await flush();
  document.querySelector('#ti-file-list [data-act="download"]').click();
  await flush(4);
  $('item-back').click();
  release();
  await flush(40);
  assert.equal(saved.length, 0, 'nothing saved after Close');
  assert.equal(sent.filter((m) => m.type === 'popup.attachment-read').length, 1, 'no further chunk is asked for');
});

test('a login with files offers them from its menu (the app only)', async () => {
  fresh();
  const $ = await openPopup();
  const more = $('list').querySelector('.actions [aria-haspopup], .actions button:last-child');
  assert.ok(more, 'row actions exist');
  more.click();
  await flush();
  const entry = document.getElementById('row-files') || [...document.querySelectorAll('[role="menuitem"]')].find((n) => /file/i.test(n.textContent));
  assert.ok(entry, 'Files entry in the login menu');
  entry.click();
  await flush();
  assert.ok($('ti-files-show'));
  assert.ok(!sent.some((m) => m.type === 'popup.item-get'), 'a login has no typed detail');
});
