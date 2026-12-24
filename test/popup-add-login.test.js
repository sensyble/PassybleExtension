// Where "Add login" stands in the popup: at the top, under the search, and when it shows.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

let reply = () => ({ ok: true, result: null });
let instance = 0;
let tabAddress = 'https://github.com/login';

const ITEMS = [{ id: 'gh', title: 'GitHub', username: 'octo' }, { id: 'gw', title: 'GitHub work', username: 'mona' }];
const STATE = { url: 'https://github.com/login', supported: true, locked: false, pending_otp: null, items: ITEMS, can_edit: true,
  can_search: true, can_cards: true };

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function openPopup(state = STATE, filter = '', answer = () => undefined) {
  reply = (msg) => {
    const own = answer(msg);
    if (own) return own;
    if (msg.type === 'popup.state') return { ok: true, result: state };
    if (msg.type === 'popup.search') return { ok: true, result: { items: [] } };
    if (msg.type === 'popup.forms') return { ok: true, result: { cards: [], identities: [] } };
    return { ok: true, result: null };
  };
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://extension.test/', pretendToBeVisual: true });
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  await import(`../src/popup/popup.js?instance=add-${++instance}`);
  await flush();
  const $ = (id) => dom.window.document.getElementById(id);
  if (filter) { $('filter').click(); $(`type-${filter}`).click(); await flush(); }
  const type = async (q) => {
    $('search').value = q;
    $('search').dispatchEvent(new dom.window.Event('input'));
    await new Promise((r) => setTimeout(r, 320));
    await flush();
  };
  return { window: dom.window, $, type };
}

const atTop = ($) => $('add-login').parentElement === $('add-row') && !$('add-login').hidden;
const before_ = (a, b) => !!(a.compareDocumentPosition(b) & a.ownerDocument.defaultView.Node.DOCUMENT_POSITION_FOLLOWING);

before(() => {
  globalThis.chrome = {
    runtime: { id: 'pass-ext', sendMessage: async (msg) => reply(msg), onMessage: { addListener: () => {} }, openOptionsPage: () => {} },
    tabs: { query: async () => [{ id: 1, url: tabAddress }] },
    storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), set: async () => {} } },
  };
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { const t = realSetInterval(fn, ms); t.unref?.(); return t; };
});

test('Add login stands under the search, above every list, outlined, with a text label', async () => {
  const { $ } = await openPopup();
  assert.ok(atTop($));
  assert.equal($('add-login').textContent, 'Add login');
  assert.ok(!$('add-login').classList.contains('primary'));
  assert.equal($('add-row').parentElement, $('search').closest('.list-top'), 'one block with the search: it stays while lists scroll');
  for (const id of ['list', 'similar', 'results', 'forms', 'notes', 'typed']) assert.ok(before_($('add-login'), $(id)), id);
  // Tab order: search, filter, Add login, then the rows.
  assert.ok(before_($('search'), $('filter')) && before_($('filter'), $('add-login')));
  assert.equal($('site-title').hidden, false, 'it shares its line with "On this site"');
  assert.equal($('site-title').parentElement, $('add-row'));
});

test('it stays during a search, with and without a match', async () => {
  const { $, type } = await openPopup();
  await type('work');
  assert.ok(atTop($));
  await type('nothing like this');
  assert.ok(atTop($));
  assert.equal($('site-title').hidden, true);
});

test('a site without logins: the one big button in the empty state, at the top again while searching', async () => {
  const { $, type, window } = await openPopup({ ...STATE, items: [] });
  assert.equal(window.document.querySelectorAll('.add-login').length, 1);
  assert.equal($('add-login').parentElement, $('empty-state'));
  assert.ok($('add-login').classList.contains('primary'));
  assert.equal($('add-login').hidden, false);
  await type('git');
  assert.ok(atTop($));
  assert.ok(!$('add-login').classList.contains('primary'));
});

test('hidden under a filter that shows no logins, kept under one that does', async () => {
  assert.equal((await openPopup(STATE, 'cards')).$('add-login').hidden, true);
  for (const kind of ['logins', 'twofa']) assert.equal((await openPopup(STATE, kind)).$('add-login').hidden, false, kind);
});

test('hidden where nothing can be added', async () => {
  assert.equal((await openPopup({ ...STATE, can_edit: false })).$('add-login').hidden, true, 'an app too old to edit');
  assert.equal((await openPopup({ url: STATE.url, supported: true, locked: true })).$('add-login').hidden, true, 'locked');
  assert.equal((await openPopup({ ...STATE, read_only: 'app' })).$('add-login').hidden, true, 'read-only');
});

test('a page that is no website: shown only when the background can add there', async () => {
  const page = { url: 'chrome://extensions/', supported: false };
  assert.equal((await openPopup(page)).$('add-login').hidden, true);
  const { $ } = await openPopup({ ...page, can_add: true });
  assert.ok(atTop($));
  assert.equal($('search').closest('.search-row').hidden, true);
  $('search-vault').click();
  assert.ok(atTop($));
});

test('Add login on a new tab: no made-up name or website, the website typed goes along, a missing one is asked for', async () => {
  tabAddress = 'chrome://newtab/';
  const saves = [];
  const { $, window } = await openPopup({ url: tabAddress, supported: false, no_site: true, can_add: true, locked: false, can_search: true, items: [] }, '', (msg) => {
    if (msg.type !== 'popup.edit-save') return undefined;
    saves.push(msg);
    return msg.fields.urls.length ? { ok: true, result: { id: 'n' } }
      : { ok: false, error: { code: 'invalid_params', message: 'x', reason: 'website_needed' } };
  });
  const { document } = window;
  $('add-login').click();
  await flush();
  const website = document.querySelector('.ed-url-row input');
  assert.equal($('ed-title').value, '');
  assert.equal(website.value, '');
  assert.equal(document.activeElement, $('ed-title'));
  $('ed-title').value = 'Shop';
  document.querySelector('form.ed').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await flush();
  assert.match(document.body.textContent, /Enter the website this login is for/);
  assert.equal(document.activeElement, website);
  website.value = 'shop.example';
  document.querySelector('form.ed').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await flush();
  assert.deepEqual(saves.at(-1).fields.urls, ['shop.example']);
  assert.ok(atTop($), 'saved: the start view again');
  tabAddress = 'https://github.com/login';
});
