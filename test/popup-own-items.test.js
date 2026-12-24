// The popup with the vault in this browser: every login the search finds is edited and deleted here, whatever its site, and
// so are notes, cards and identities (no Passyble app does it for this vault). Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flush, ok, openPopup, wait } from './helpers/popup.js';
import { fakeIndexedDb, sessionArea } from './helpers/session-area.js';

const HOME = { id: 'home', name: '', home: true, kind: 'personal', role: null, can_edit: true, can_reveal: true };
const TEAM = { id: 'team', name: 'Team', home: false, kind: 'org', role: 'view', can_edit: false, can_reveal: true };
const STATE = { url: 'https://example.com/login', supported: true, locked: false, items: [], can_edit: true, can_search: true, can_cards: true,
  can_identities: true, can_note_list: true, can_typed: true, can_scan: true, vaults: [HOME, TEAM] };
const BROWSER = { ...STATE, browser: true, can_typed_edit: true };
const FOUND = [{ id: 'r1', title: 'Router', username: 'admin', domain: '', has_totp: true, vault_id: 'home' },
  { id: 't1', title: 'Team router', username: 'ops', domain: 'router.example', vault_id: 'team' }];
const LOGIN = { id: 'r1', title: 'Router', username: 'admin', password: 'demo-pass-1', urls: [], url_rules: [], notes: '',
  totp: { code: '123456', remaining_secs: 20, period: 30 }, read_only: false, vault: HOME };

function background(state, over = {}) {
  return (msg) => {
    if (over[msg.type]) return over[msg.type](msg);
    switch (msg.type) {
      case 'popup.state': return ok(state);
      case 'popup.search': return ok({ items: FOUND, vaults: [HOME, TEAM] });
      case 'popup.login-get': return ok(LOGIN);
      case 'popup.login-save': return ok({ id: msg.id });
      case 'popup.login-delete': return ok({ deleted: true });
      case 'popup.login-code': return ok({ code: '654321', remaining_secs: 30 });
      case 'popup.forms': return ok({ cards: [{ id: 'c1', title: 'Router card', last4: '1111', brand: 'visa', vault_id: 'home' }],
        identities: [{ id: 'i1', title: 'Router owner', full_name: 'Ann Demo', vault_id: 'home' }] });
      case 'popup.notes': return ok({ items: [{ id: 'n1', title: 'Router note', vault_id: 'home' }], vaults: [HOME] });
      case 'popup.note-get': return ok({ id: 'n1', title: 'Router note', notes: 'Behind the shelf' });
      case 'popup.items': return ok({ items: [], vaults: [HOME] });
      case 'popup.typed-get': return ok({ n1: { id: 'n1', kind: 'note', title: 'Router note', notes: 'Behind the shelf', urls: [], data: {} },
        c1: { id: 'c1', kind: 'card', title: 'Router card', notes: '', urls: [], data: { cardholder_name: 'Ann', number: '4111111111111111', expiry_month: 4, expiry_year: 2031, security_code: '', pin: '' } },
        i1: { id: 'i1', kind: 'identity', title: 'Router owner', notes: '', urls: [], data: { first_name: 'Ann', last_name: 'Demo' } } }[msg.id]);
      case 'popup.typed-save': return ok({ id: msg.edit.id, kind: msg.edit.kind, title: msg.edit.title });
      case 'popup.item-get': return ok({ id: msg.id, kind: 'note', title: 'x', fields: [], urls: [], notes: '' });
      default: return undefined;
    }
  };
}

const rowOf = (document, id) => document.querySelector(`li[data-id="${id}"]`);
async function editFrom(document, id) {
  rowOf(document, id).querySelector('.actions button:last-child').click();
  await flush();
  const item = document.getElementById('row-edit');
  item?.click();
  await flush();
  return !!item;
}

test('a login of another site or none, found by the search: Edit, save, its code, Move to trash with Undo', async () => {
  const p = await openPopup(background(BROWSER));
  await p.search('router');
  assert.equal(await editFrom(p.document, 'r1'), true);
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-title').value, 'Router');
  assert.equal(p.of('popup.edit-get').length, 0, 'not asked for by the tab\'s site');
  p.$('ed-title').value = 'Attic router';
  p.$('ed-save').click();
  await flush();
  const [save] = p.of('popup.login-save');
  assert.deepEqual([save.id, save.fields.title, save.fields.urls, 'totp' in save.fields], ['r1', 'Attic router', [], false]);
  assert.equal(p.of('popup.edit-save').length, 0);
  assert.equal(p.view(), 'list');

  await p.search('router');
  await editFrom(p.document, 'r1');
  p.$('ed-more').click();
  p.$('ed-delete').click();
  await flush();
  assert.deepEqual(p.of('popup.login-delete').map((m) => m.id), ['r1']);
  assert.match(p.snack(), /^Moved “Router” to trash/);
  p.$('snack').querySelector('button').click();
  await flush();
  assert.deepEqual(p.of('popup.trash-restore').map((m) => m.id), ['r1']);
  assert.equal(p.of('popup.edit-restore').length, 0);
});

test('a view-only vault\'s login and the Passyble app\'s vault have no Edit in the search', async () => {
  const p = await openPopup(background(BROWSER));
  await p.search('router');
  assert.equal(await editFrom(p.document, 't1'), false);
  const app = await openPopup(background(STATE));
  await app.search('router');
  assert.equal(await editFrom(app.document, 'r1'), false);
  assert.equal(await editFrom(app.document, 'n1'), false);
});

test('a login left unsaved in the editor comes back as that login, on whatever page', async () => {
  const session = sessionArea();
  globalThis.indexedDB = fakeIndexedDb();
  const p = await openPopup(background(BROWSER), { session });
  await p.search('router');
  await editFrom(p.document, 'r1');
  p.type('ed-title', 'Half typed');
  p.closePage();
  await wait(200);
  await flush();

  const again = await openPopup(background(BROWSER), { session, url: 'https://other.example/' });
  again.$('draft-tip-continue').click();
  await flush();
  assert.equal(again.of('popup.login-get').length, 1);
  assert.equal(again.$('ed-title').value, 'Half typed');
  delete globalThis.indexedDB;
});

test('notes, cards and identities: Edit from the row and the note\'s view, with the desktop\'s fields', async () => {
  const p = await openPopup(background(BROWSER));
  await p.search('router');
  assert.equal(await editFrom(p.document, 'c1'), true);
  assert.equal(p.$('item-heading').textContent, 'Edit card');
  assert.equal(p.$('ti-f-card-expiry-month').value, '4');
  p.$('ti-f-card-expiry-year').value = '203';
  p.$('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(p.$('ti-msg').textContent, 'Enter the expiry year with four digits (e.g. 2031)');
  assert.equal(p.of('popup.typed-save').length, 0);
  p.$('ti-f-card-expiry-year').value = '2033';
  p.$('ti-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.deepEqual([p.of('popup.typed-save')[0].edit.data.expiry_month, p.of('popup.typed-save')[0].edit.data.expiry_year], [4, 2033]);
  assert.equal(p.of('popup.forms').length, 2, 'the list is read again');
  p.$('ti-close').click();
  await flush();

  await p.search('router');
  assert.equal(await editFrom(p.document, 'i1'), true);
  assert.deepEqual([...p.document.querySelectorAll('.ti-group')].map((h) => h.textContent), ['Name', 'Contact', 'Address', 'Other']);
  p.$('ti-cancel').click();
  await flush();
  assert.equal(p.view(), 'list', 'opened from the list: Cancel goes back there');

  rowOf(p.document, 'n1').querySelector('.item-main').click();
  await flush();
  assert.equal(p.view(), 'note');
  p.$('note-edit').click();
  await flush();
  assert.equal(p.$('item-heading').textContent, 'Edit note');
  assert.equal(p.$('ti-notes').value, 'Behind the shelf');
  const app = await openPopup(background(STATE));
  await app.search('router');
  rowOf(app.document, 'n1').querySelector('.item-main').click();
  await flush();
  assert.equal(app.$('note-edit'), null, 'the Passyble app edits its own notes');
});
