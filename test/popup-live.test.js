// A popup that is open while something changes in the Passyble app (or another browser): its lists follow at once and
// keep what the person is doing; an item open in it says that it changed and is never written over. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, answers, fail, flush, ok, openPopup, wait } from './helpers/popup.js';
import { fakeIndexedDb, sessionArea } from './helpers/session-area.js';

const login = (id, title, more = {}) => ({ id, title, username: `${id}@example.com`, has_totp: false, has_passkey: false, ...more });
const CHANGED = { type: 'vault_changed' };

/** The app: `db` is read for every answer. */
function app(db, more = {}) {
  return answers({
    'popup.state': () => ok({ ...STATE, items: structuredClone(db.items), ...db.state }),
    'popup.items': () => ok({ items: structuredClone(db.typed || []) }),
    'popup.notes': () => ok({ items: structuredClone(db.notes || []) }),
    'popup.search': (msg) => ok({ items: db.items.filter((i) => i.title.toLowerCase().includes(msg.query.toLowerCase())) }),
    'popup.item-version': (msg) => (db.versions?.[msg.id] ? ok({ updated_at: db.versions[msg.id] }) : fail('not_found')),
    ...more,
  });
}
const titles = (p) => [...p.$('list').querySelectorAll('li:not([hidden]) .title')].map((n) => n.textContent);

test('a login saved in the app is in the open list at once, under the person\'s hands: search text, selected row and focus stay', async () => {
  const db = { items: [login('a', 'Alpha one'), login('b', 'Alpha two')] };
  const p = await openPopup(app(db));
  await p.search('alpha');
  p.$('search').dispatchEvent(new p.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  p.$('search').dispatchEvent(new p.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  assert.equal(p.$('list').querySelector('li.active').dataset.id, 'b');
  p.$('list').querySelector('[data-id="b"] button[title="More"]').focus();
  let loadingShown = false;
  new p.dom.window.MutationObserver(() => { if (!p.$('view-loading').hidden) loadingShown = true; })
    .observe(p.$('view-loading'), { attributes: true });

  db.items = [login('new', 'Alpha new'), ...db.items, login('z', 'Zulu')];
  const at = performance.now();
  await p.tell(CHANGED);
  assert.ok(performance.now() - at < 300, `${performance.now() - at} ms`);
  assert.deepEqual(titles(p), ['Alpha new', 'Alpha one', 'Alpha two'], 'the filter stays too');
  assert.equal(p.$('search').value, 'alpha');
  assert.equal(p.$('list').querySelector('li.active').dataset.id, 'b');
  assert.equal(p.document.activeElement, p.$('list').querySelector('[data-id="b"] button[title="More"]'));
  assert.equal(loadingShown, false, 'no spinner');
  assert.equal(p.of('popup.state').at(-1).again, true, 'what is said to a popup once is left alone');
  assert.deepEqual(p.of('popup.search').map((m) => m.again), [undefined, true], 'reading the results again is not a person typing');

  // Deleted in the app: gone here, the focus goes to the search.
  db.items = db.items.filter((i) => i.id !== 'b');
  await p.tell(CHANGED);
  assert.deepEqual(titles(p), ['Alpha new', 'Alpha one']);
  assert.equal(p.document.activeElement, p.$('search'));
});

test('a notice without a difference redraws nothing; a burst is asked for once more, not once each', async () => {
  const db = { items: [login('a', 'Alpha')], typed: [{ id: 'w', kind: 'wifi', title: 'Home Wi-Fi' }] };
  const p = await openPopup(app(db));
  const row = p.$('list').firstElementChild;
  await p.tell(CHANGED);
  assert.equal(p.$('list').firstElementChild, row, 'the same row');
  const before = p.of('popup.state').length;
  for (let i = 0; i < 10; i++) p.tell(CHANGED);
  await flush(30);
  assert.equal(p.of('popup.state').length, before + 2);
  assert.equal(p.$('list').firstElementChild, row);
});

test('locked meanwhile, or another vault with other rights: the popup opens anew', async () => {
  const db = { items: [login('a', 'Alpha')] };
  const p = await openPopup(app(db));
  db.state = { locked: true, soft_locked: false, items: undefined };
  await p.tell(CHANGED);
  assert.equal(p.view(), 'locked');
});

test('the background stopped and is back: the popup connects again and reads what it missed', async () => {
  const db = { items: [login('a', 'Alpha')] };
  const p = await openPopup(app(db));
  assert.equal(p.ports.length, 1);
  db.items.push(login('b', 'Beta'));
  await wait(1050);
  p.ports[0].forEach((gone) => gone());
  await flush();
  assert.equal(p.ports.length, 2);
  assert.deepEqual(titles(p), ['Alpha', 'Beta']);
  p.ports[1].forEach((gone) => gone());
  await flush();
  assert.equal(p.ports.length, 2, 'not in a loop');
});

const EDIT = { id: 'a', title: 'Alpha', username: 'ann', password: 'old-demo-1', notes: '', urls: ['https://example.com'], totp: null };

async function editing(db, more = {}) {
  const p = await openPopup(app(db, { 'popup.edit-get': () => ok({ ...EDIT, password: db.password }), 'popup.edit-save': () => ok({ id: 'a' }), ...more }));
  p.$('list').querySelector('[data-id="a"] button[title="More"]').click();
  p.$('row-edit').click();
  await flush();
  assert.equal(p.view(), 'edit');
  return p;
}

test('the login open in the editor changes in the app: it says so, what was typed stays, and Save leaves the new password alone', async () => {
  const db = { items: [login('a', 'Alpha')], versions: { a: 100 }, password: 'old-demo-1' };
  const p = await editing(db);
  p.type('ed-notes', 'typed here');
  await p.tell(CHANGED); // another item
  assert.equal(p.$('changed-tip').hidden, true);
  Object.assign(db, { versions: { a: 200 }, password: 'new-demo-2' });
  await p.tell(CHANGED);
  assert.equal(p.$('changed-tip').hidden, false);
  assert.equal(p.$('changed-tip').closest('.view').id, 'view-edit');
  assert.equal(p.$('changed-tip-text').textContent, 'This item was changed meanwhile. Save writes only what you changed here.');
  assert.equal(p.$('ed-notes').value, 'typed here');
  p.$('ed-save').click();
  await flush();
  assert.deepEqual(p.of('popup.edit-save').map((m) => m.fields), [{ notes: 'typed here' }], 'not the old password');
  assert.equal(p.view(), 'list');
  assert.equal(p.$('changed-tip').hidden, true);
});

/** The form left in the popup, which closes; then the login changes in the app and the popup opens again. */
async function leftAndChanged(typeIn) {
  globalThis.indexedDB = fakeIndexedDb();
  const session = sessionArea();
  const db = { items: [login('a', 'Alpha')], versions: { a: 100 }, password: 'old-demo-1' };
  const more = { 'popup.login-get': () => ok({ ...EDIT, password: db.password }), 'popup.edit-get': () => ok({ ...EDIT, password: db.password }),
    'popup.login-save': () => ok({ id: 'a' }), 'popup.edit-save': () => ok({ id: 'a' }) };
  let p = await openPopup(app(db, more), { session });
  p.$('list').querySelector('[data-id="a"] button[title="More"]').click();
  p.$('row-edit').click();
  await flush();
  typeIn(p);
  p.closePage();
  await wait(200);
  await flush();
  Object.assign(db, { versions: { a: 200 }, password: 'new-demo-2' });
  p = await openPopup(app(db, more), { session });
  p.$('draft-tip-continue').click();
  await flush();
  return { p, db, saved: () => [...p.of('popup.login-save'), ...p.of('popup.edit-save')].map((m) => m.fields) };
}

test('a form that was left open and restored after the password changed in the app: Save sends only what was typed', async () => {
  const { p, saved } = await leftAndChanged((form) => form.type('ed-title', 'Alpha renamed'));
  assert.deepEqual([p.$('ed-title').value, p.$('ed-password').value], ['Alpha renamed', 'new-demo-2']);
  p.$('ed-save').click();
  await flush();
  assert.deepEqual(saved(), [{ title: 'Alpha renamed' }], 'not the password of the old form');
  delete globalThis.indexedDB;
});

test('restored, then "Show new version": what was typed is gone, also from what is kept', async () => {
  const { p, db, saved } = await leftAndChanged((form) => form.type('ed-title', 'Alpha renamed'));
  db.versions = { a: 300 };
  await p.tell(CHANGED);
  p.$('changed-tip-show').click();
  await flush();
  assert.equal(p.$('ed-title').value, 'Alpha');
  p.$('ed-save').click();
  await flush();
  assert.deepEqual(saved(), [], 'nothing to write');
  assert.equal(p.$('draft-tip').hidden, true);
  delete globalThis.indexedDB;
});

test('"Show new version" reads the login again; a deleted one says so; the own save is no change made elsewhere', async () => {
  const db = { items: [login('a', 'Alpha')], versions: { a: 100 }, password: 'old-demo-1' };
  let p;
  p = await editing(db, { 'popup.edit-save': async () => { db.versions = { a: 300 }; await p.tell(CHANGED); return fail('internal'); } });
  p.type('ed-notes', 'typed here');
  Object.assign(db, { versions: { a: 200 }, password: 'new-demo-2' });
  await p.tell(CHANGED);
  p.$('changed-tip-show').click();
  await flush();
  assert.deepEqual([p.view(), p.$('ed-password').value, p.$('ed-notes').value, p.$('changed-tip').hidden], ['edit', 'new-demo-2', '', true]);
  p.type('ed-notes', 'again');
  p.$('ed-save').click();
  await flush();
  assert.equal(p.$('changed-tip').hidden, true);
  db.versions = {};
  await p.tell(CHANGED);
  assert.equal(p.$('changed-tip-text').textContent, 'This item was deleted meanwhile');
  assert.equal(p.$('changed-tip-show').hidden, true);
  assert.equal(p.$('ed-notes').value, 'again');
});

test('a note open in the popup: the same line, and the new text after a click; an older app that can\'t tell says nothing', async () => {
  const db = { items: [], notes: [{ id: 'n', title: 'Door code' }], versions: { n: 1 } };
  let text = '1111';
  const table = { 'popup.note-get': () => ok({ id: 'n', title: 'Door code', notes: text }) };
  let p = await openPopup(app(db, table));
  await p.filter('notes');
  p.$('notes-list').querySelector('button.item-main').click();
  await flush();
  assert.equal(p.$('note-text').textContent, '1111');
  text = '2222';
  db.versions = { n: 2 };
  await p.tell(CHANGED);
  assert.equal(p.$('changed-tip-text').textContent, 'This item was changed meanwhile');
  assert.equal(p.$('note-text').textContent, '1111', 'reading it again may ask for the password: a click');
  p.$('changed-tip-show').click();
  await flush();
  assert.equal(p.$('note-text').textContent, '2222');

  p = await openPopup(app(db, { ...table, 'popup.item-version': () => fail('not_supported') }));
  await p.filter('notes');
  p.$('notes-list').querySelector('button.item-main').click();
  await flush();
  await p.tell(CHANGED);
  assert.equal(p.$('changed-tip').hidden, true);
});
