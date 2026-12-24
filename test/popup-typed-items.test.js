// The typed kinds in the popup (real popup.html + popup.js in jsdom): the type filter, the detail view with masked
// secrets, Show and Copy, the Wi-Fi QR code after a click, the bank account's last 4, and in the vault in this
// browser the type picker, the editor, save and delete. Demo data only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

let reply = () => ({ ok: true, result: null });
let instance = 0;
let store = {};
let sent = [];
let clipboard = [];
let listeners = [];

const ok = (result) => ({ ok: true, result });
const fail = (code, message = code) => ({ ok: false, error: { code, message } });
const HOME = { id: 'home', name: '', home: true, kind: 'personal', role: null, can_edit: true, can_reveal: true };
const LOGIN = { id: 'l1', title: 'GitHub', username: 'octo', vault_id: 'home' };
const STATE = { url: 'https://example.com/login', supported: true, locked: false, pending_otp: null, items: [LOGIN], can_edit: true,
  can_search: true, can_favorites: true, can_typed: true, vaults: [HOME] };
const TYPED = [
  { id: 'w1', kind: 'wifi', title: 'Home Wi-Fi', detail: 'HomeNet', favorite: true, updated: 1, attachments: 0, vault_id: 'home' },
  { id: 'b1', kind: 'bank_account', title: 'Savings', detail: 'Demo Bank, •••• 6789', favorite: false, updated: 1, attachments: 2, vault_id: 'home' },
  { id: 's1', kind: 'ssh_key', title: 'Laptop key', detail: 'ed25519, SHA256:abc', favorite: false, updated: 1, attachments: 0, vault_id: 'home' },
];
const GET = {
  w1: { id: 'w1', kind: 'wifi', title: 'Home Wi-Fi', detail: 'HomeNet', urls: [], notes: '', favorite: true, updated: 1, attachments: [],
    fields: [{ name: 'password', secret: true }, { name: 'wifi.ssid', value: 'HomeNet', secret: false },
      { name: 'wifi.security', value: 'wpa2', secret: false }, { name: 'wifi.hidden', value: 'true', secret: false }] },
  b1: { id: 'b1', kind: 'bank_account', title: 'Savings', detail: 'Demo Bank, •••• 6789', urls: [], notes: 'Joint account', favorite: false,
    updated: 1, attachments: [{ id: 'f1', name: 'a.pdf', mime: 'application/pdf', size: 10, created: 1 }, { id: 'f2', name: 'b.pdf', mime: 'application/pdf', size: 10, created: 1 }],
    fields: [{ name: 'bank.bank_name', value: 'Demo Bank', secret: false }, { name: 'bank.account_type', value: 'savings', secret: false },
      { name: 'bank.account_number', secret: true }, { name: 'bank.iban', secret: true }] },
};
const REVEAL = { 'w1:password': 'demo-wifi-pass', 'b1:bank.account_number': '000123456789', 'b1:bank.iban': 'DE00 0000 0000 0000 6789' };

function agent({ state = STATE, extra = {} } = {}) {
  return (msg) => {
    sent.push(msg);
    if (Object.hasOwn(extra, msg.type)) return extra[msg.type](msg);
    switch (msg.type) {
      case 'popup.state': return ok(state);
      case 'popup.items': return ok({ items: TYPED, truncated: false, locked: false, vaults: [HOME] });
      case 'popup.item-get': return GET[msg.id] ? ok(GET[msg.id]) : fail('not_found');
      case 'popup.item-reveal': {
        const value = REVEAL[`${msg.id}:${msg.field}`];
        if (value === undefined) return fail('not_found');
        return ok(msg.copy ? { copied: true } : { name: msg.field, value });
      }
      case 'popup.wifi-qr': return ok({ ssid: 'HomeNet', size: 29, path: 'M4 4h1v1h-1z' });
      default: return ok(null);
    }
  };
}

const flush = async (n = 14) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function openPopup() {
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://extension.test/', pretendToBeVisual: true });
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = { close: () => {} };
  await import(`../src/popup/popup.js?instance=${++instance}`);
  await flush();
  return (id) => dom.window.document.getElementById(id);
}

async function press(kind) {
  document.getElementById('filter').click();
  document.getElementById(`type-${kind}`).click();
  await flush();
}

const typedRows = ($) => [...$('typed-list').children].filter((li) => !li.hidden).map((li) => li.dataset.id);
const snackText = ($) => $('snack').textContent;

before(() => {
  globalThis.chrome = {
    runtime: { id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`, sendMessage: async (msg) => reply(msg),
      onMessage: { addListener: (fn) => { listeners.push(fn); } }, openOptionsPage: () => {} },
    tabs: { query: async () => [{ id: 1, windowId: 7, url: 'https://example.com/login' }], create: async () => ({ id: 9 }) },
    storage: {
      local: { get: async (key) => (typeof key === 'string' && key in store ? { [key]: store[key] } : {}), set: async (obj) => { Object.assign(store, obj); } },
      sync: { get: async () => ({}), set: async () => {} },
    },
  };
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { const t = realSetInterval(fn, ms); t.unref?.(); return t; };
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (text) => { clipboard.push(text); } } }, configurable: true });
});

function fresh(options) {
  store = {};
  sent = [];
  clipboard = [];
  listeners = [];
  reply = agent(options);
}

test('the filter offers the kinds the vault has; a kind lists its items with their icon and public line', async () => {
  fresh();
  const $ = await openPopup();
  const names = (() => {
    document.getElementById('filter').click();
    try { return [...document.querySelectorAll('.popover [id^="type-"]')].map((b) => b.id); } finally { document.getElementById('filter').click(); }
  })();
  assert.ok(names.includes('type-wifi') && names.includes('type-bank_account') && names.includes('type-ssh_key'));
  assert.ok(!names.includes('type-passport'), 'only kinds the vault has');
  assert.deepEqual(typedRows($), [], 'All without a search shows none');

  await press('wifi');
  assert.deepEqual(typedRows($), ['w1']);
  assert.equal($('typed-title').textContent, 'Wi-Fi networks');
  const row = $('typed-list').firstElementChild;
  assert.equal(row.dataset.kind, 'wifi');
  assert.ok(row.querySelector('.avatar svg'), 'the kind\'s icon');
  assert.equal(row.querySelector('.sub').textContent, 'HomeNet');
  assert.equal([...$('list').children].filter((li) => !li.hidden).length, 0, 'no logins under a typed kind');
  const listed = sent.filter((m) => m.type === 'popup.items');
  assert.equal(listed.length, 1, 'listed once');

  await press('favorites');
  assert.deepEqual(typedRows($), ['w1'], 'Favorites show favorite typed items');

  await press('all');
  $('search').value = 'sav';
  $('search').dispatchEvent(new Event('input'));
  await flush();
  assert.deepEqual(typedRows($), ['b1'], 'a search under All finds them by title or public line');
});

test('older apps without items.typed: no typed list, no request', async () => {
  fresh({ state: { ...STATE, can_typed: false } });
  const $ = await openPopup();
  assert.equal($('typed').hidden, true);
  assert.equal(sent.filter((m) => m.type === 'popup.items').length, 0);
});

test('detail view: secrets masked until Show, Copy goes through the app, the bank account shows its last 4, files counted', async () => {
  fresh();
  const $ = await openPopup();
  await press('bank_account');
  $('typed-list').querySelector('button.item-main').click();
  await flush();
  assert.equal($('view-item').hidden, false);
  assert.equal($('item-heading').textContent, 'Savings');
  const body = $('item-body');
  assert.match(body.textContent, /Bank account/);
  assert.match(body.textContent, /Demo Bank/);
  assert.match(body.textContent, /Savings/, 'the account type\'s name');
  const number = body.querySelector('[data-field="bank.account_number"]');
  assert.equal(number.textContent, '•••• 6789');
  assert.ok(!body.textContent.includes('000123456789'), 'no secret before Show');
  assert.equal(body.querySelector('#ti-files').textContent, '2 files attached');
  assert.match(body.textContent, /Joint account/);
  assert.equal(body.querySelector('#ti-edit'), null, 'the app edits typed items');
  assert.match(body.textContent, /Edit this item in the Passyble app/);

  const show = number.parentElement.querySelector('button[aria-label="Show Account number"]');
  show.click();
  await flush();
  assert.equal(number.textContent, '000123456789');
  assert.equal(number.parentElement.querySelector('button').getAttribute('aria-label'), 'Hide Account number');
  number.parentElement.querySelector('button').click();
  await flush();
  assert.equal(number.textContent, '•••• 6789', 'hidden again');

  const iban = body.querySelector('[data-field="bank.iban"]');
  iban.parentElement.querySelector('button[aria-label="Copy IBAN"]').click();
  await flush();
  const copied = sent.filter((m) => m.type === 'popup.item-reveal' && m.copy);
  assert.deepEqual(copied.map((m) => [m.id, m.field]), [['b1', 'bank.iban']]);
  assert.deepEqual(clipboard, [], 'the app copied it, not the browser');
  assert.equal(snackText($), 'IBAN copied, clears in 45 s');

  // Closing drops the view.
  $('item-back').click();
  await flush();
  assert.equal($('view-item').hidden, true);
  assert.equal($('item-body').children.length, 0);
});

test('an app that can\'t copy: the value goes through the browser\'s clipboard, cleared later', async () => {
  fresh({ extra: {
    'popup.item-reveal': (msg) => (msg.copy ? fail('not_supported') : ok({ name: msg.field, value: REVEAL[`${msg.id}:${msg.field}`] })),
    'clipboard.copied': () => ok({ scheduled: true }),
  } });
  const $ = await openPopup();
  await press('wifi');
  $('typed-list').querySelector('button.item-main').click();
  await flush();
  const pass = $('item-body').querySelector('[data-field="password"]');
  pass.parentElement.querySelector('button[aria-label="Copy Password"]').click();
  await flush();
  assert.deepEqual(clipboard, ['demo-wifi-pass']);
  assert.ok(sent.some((m) => m.type === 'clipboard.copied'), 'the background clears it later');
  assert.equal(snackText($), 'Password copied, clears in 45 s');
});

test('Wi-Fi: the QR code only after a click, with the network\'s name; hidden network shown as Yes', async () => {
  fresh();
  const $ = await openPopup();
  await press('wifi');
  $('typed-list').querySelector('button.item-main').click();
  await flush();
  const body = $('item-body');
  assert.match(body.textContent, /WPA2/);
  assert.match(body.textContent, /Hidden network/);
  assert.equal(body.querySelector('svg.ti-qr-code'), null, 'no QR code before the click');
  assert.equal(sent.filter((m) => m.type === 'popup.wifi-qr').length, 0);
  $('ti-show-qr').click();
  await flush();
  const svg = body.querySelector('svg.ti-qr-code');
  assert.ok(svg);
  assert.equal(svg.getAttribute('viewBox'), '0 0 29 29');
  assert.equal(svg.querySelector('path').getAttribute('d'), 'M4 4h1v1h-1z');
  assert.match(body.textContent, /Join HomeNet/);
  $('ti-close').click();
  await flush();
  assert.equal(document.querySelector('svg.ti-qr-code'), null, 'gone with the view');
});

test('the vault in this browser: New item picks a type, the form saves the kind\'s fields, Edit keeps the kind, Delete trashes', async () => {
  const saved = [];
  const deleted = [];
  fresh({
    state: { ...STATE, browser: true, can_typed_edit: true },
    extra: {
      'popup.typed-save': (msg) => { saved.push(msg.edit); return ok({ id: msg.edit.id || 'n1', kind: msg.edit.kind, title: msg.edit.title || 'HomeNet' }); },
      'popup.item-get': (msg) => ok(GET[msg.id] || { ...GET.w1, id: msg.id }),
      'popup.typed-get': (msg) => ok({ id: msg.id, kind: 'wifi', title: 'Home Wi-Fi', notes: '', username: '', password: 'demo-wifi-pass',
        urls: [], favorite: true, attachments: 0, data: { ssid: 'HomeNet', security: 'wpa2', hidden: true, future: 'kept by the vault' } }),
      'popup.typed-delete': (msg) => { deleted.push(msg.id); return ok({ deleted: true }); },
    },
  });
  const $ = await openPopup();
  $('menu-btn').click();
  document.getElementById('menu-new-item').click();
  await flush();
  assert.equal($('view-item').hidden, false);
  const kinds = [...$('ti-picker').querySelectorAll('button[data-kind]')].map((b) => b.dataset.kind);
  assert.deepEqual(kinds, ['note', 'card', 'identity', 'ssh_key', 'api_credential', 'bank_account', 'passport', 'driver_licence', 'wifi', 'software_licence', 'crypto_wallet']);
  $('ti-picker').querySelector('button[data-kind="identity"]').click();
  await flush();
  assert.equal($('ti-f-identity-honorific').placeholder, 'Mr, Ms, Dr', 'told apart from the item\'s own title');
  $('ti-cancel').click();
  await flush();
  $('menu-btn').click();
  document.getElementById('menu-new-item').click();
  await flush();
  $('ti-picker').querySelector('button[data-kind="wifi"]').click();
  await flush();
  assert.equal($('item-heading').textContent, 'New Wi-Fi network');
  assert.equal($('ti-f-wifi-security').value, 'wpa2', 'WPA2 unless another is picked');
  assert.equal($('ti-title').placeholder, 'Optional: the network name if left empty');
  $('ti-f-wifi-ssid').value = 'HomeNet';
  $('ti-f-password').value = 'demo-wifi-pass';
  $('ti-f-wifi-hidden').checked = true;
  $('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.deepEqual(saved[0], { kind: 'wifi', title: '', notes: '', password: 'demo-wifi-pass',
    data: { ssid: 'HomeNet', security: 'wpa2', hidden: true } });
  assert.equal(snackText($), 'Saved');
  assert.equal(sent.filter((m) => m.type === 'popup.items').length, 2, 'the list is read again');

  // The detail view of what was saved offers Edit; the editor reads the item whole and keeps its kind.
  $('ti-edit').click();
  await flush();
  assert.equal($('item-heading').textContent, 'Edit Wi-Fi network');
  assert.equal($('ti-f-password').value, 'demo-wifi-pass');
  assert.equal($('ti-f-wifi-hidden').checked, true);
  assert.equal(document.querySelector('[data-kind]') && $('ti-picker'), null, 'no type picker when editing');
  $('ti-f-wifi-security').value = 'wpa3';
  $('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(saved[1].id, 'n1');
  assert.equal(saved[1].kind, 'wifi');
  assert.equal(saved[1].data.security, 'wpa3');
  assert.ok(!('future' in saved[1].data), 'fields the form doesn\'t show are left to the vault, which keeps them');

  $('ti-edit').click();
  await flush();
  $('ti-delete').click();
  await flush();
  assert.deepEqual(deleted, ['n1']);
  assert.equal($('view-item').hidden, true);
  assert.match(snackText($), /^Moved “Home Wi-Fi” to trash Undo$/);

  // Undo takes it out of the trash again.
  $('snack').querySelector('button').click();
  await flush();
  assert.deepEqual(sent.filter((m) => m.type === 'popup.trash-restore').map((m) => m.id), ['n1']);
  assert.equal(snackText($), 'Restored');
});

test('editor: a title is needed when no field names the item; an SSH key that needs a passphrase asks for it', async () => {
  const saved = [];
  fresh({
    state: { ...STATE, browser: true, can_typed_edit: true },
    extra: {
      'popup.typed-save': (msg) => {
        saved.push(msg.edit);
        if (msg.edit.kind === 'ssh_key' && !msg.edit.passphrase) return fail('invalid_params', 'ssh_key: needs_passphrase');
        return ok({ id: 'k1', kind: msg.edit.kind, title: 'Key' });
      },
    },
  });
  const $ = await openPopup();
  $('menu-btn').click();
  document.getElementById('menu-new-item').click();
  await flush();
  $('ti-picker').querySelector('button[data-kind="api_credential"]').click();
  await flush();
  $('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(saved.length, 0);
  assert.equal($('ti-msg').textContent, 'Enter a title');

  $('ti-cancel').click();
  await flush();
  $('menu-btn').click();
  document.getElementById('menu-new-item').click();
  await flush();
  $('ti-picker').querySelector('button[data-kind="ssh_key"]').click();
  await flush();
  $('ti-title').value = 'Key';
  $('ti-f-ssh-key-private-key').value = '-----BEGIN OPENSSH PRIVATE KEY-----\ndemo\n-----END OPENSSH PRIVATE KEY-----';
  $('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal($('ti-msg').textContent, 'This key is protected by a passphrase. Enter it to import the key.');
  assert.equal($('ti-passphrase-field').hidden, false);
  $('ti-passphrase').value = 'demo passphrase';
  $('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(saved[1].passphrase, 'demo passphrase');
  assert.equal(saved[1].data.public_key, undefined, 'the public key is read by the vault, never sent');
});

test('a login found in a breach carries a Breached badge (the vault in this browser\'s automatic check)', async () => {
  fresh({ state: { ...STATE, browser: true, breached: ['l1'] } });
  const $ = await openPopup();
  const tag = $('list').querySelector('[data-id="l1"] .tag.danger');
  assert.ok(tag);
  assert.equal(tag.textContent, 'Breached');
  assert.equal(tag.title, 'This password appeared in a data breach. Change it soon.');
});

test('a search that only a typed item matches does not also say that nothing matches', async () => {
  fresh({ extra: { 'popup.search': () => ok({ items: [] }) } });
  const $ = await openPopup();
  const search = async (q) => {
    $('search').value = q;
    $('search').dispatchEvent(new Event('input'));
    await new Promise((r) => setTimeout(r, 400));
    await flush();
  };
  await search('sav');
  assert.deepEqual(typedRows($), ['b1']);
  assert.equal($('results').hidden, true);
  await search('nothing like it');
  assert.deepEqual(typedRows($), []);
  assert.equal($('results').hidden, false);
  assert.ok($('results-msg').textContent, 'nothing at all: said once');
});

test('an unlock elsewhere keeps what is being typed into a typed item; a lock still closes it', async () => {
  fresh({ state: { ...STATE, browser: true, can_typed_edit: true },
    extra: { 'popup.typed-get': (msg) => ok({ id: msg.id, kind: 'wifi', title: 'Home Wi-Fi', notes: '', password: 'demo-wifi-pass',
      urls: [], favorite: true, attachments: 0, data: { ssid: 'HomeNet', security: 'wpa2', hidden: true } }) } });
  const $ = await openPopup();
  await press('wifi');
  $('typed-list').querySelector('button.item-main').click();
  await flush();
  $('ti-edit').click();
  await flush();
  $('ti-title').value = 'Renamed';
  const loads = () => sent.filter((m) => m.type === 'popup.state').length;
  const before = loads();
  for (const fn of listeners) fn({ type: 'lock_state', locked: false });
  await flush();
  assert.equal(loads(), before);
  assert.equal($('ti-title').value, 'Renamed');
  for (const fn of listeners) fn({ type: 'lock_state', locked: true });
  await flush();
  assert.equal(loads(), before + 1);
});
