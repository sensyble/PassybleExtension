import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, answers, fail, flush, ok, openPopup, wait } from './helpers/popup.js';
import { fakeIndexedDb, sessionArea } from './helpers/session-area.js';

const SECRET = 'Demo-Pass-4711';
let session;
let idb;

beforeEach(() => {
  session = sessionArea();
  idb = fakeIndexedDb();
  globalThis.indexedDB = idb;
});

const login = { id: 'a1', title: 'Example', username: 'demo', password: 'old', notes: '', urls: ['https://example.com'] };
const table = (extra = {}) => ({
  'popup.own-vaults': { vaults: [{ id: 'v1', active: true }, { id: 'v2' }] },
  'popup.edit-get': login, 'popup.edit-save': { id: 'n1' }, ...extra,
});
const open = (state = STATE, opts = {}, extra = {}) => openPopup(answers(table(extra), state), { session, ...opts });
const kept = () => Object.values(session.data);
const saved = async () => { await wait(200); await flush(); };

async function typeLogin(p) {
  p.$('add-login').click();
  await flush();
  p.type('ed-username', 'demo@example.com');
  p.type('ed-password', SECRET);
}

test('a click beside the popup loses nothing: the new login opens again as it was left', async () => {
  let p = await open();
  await typeLogin(p);
  p.closePage(); // at once, before the short wait for typing is over
  await saved();
  assert.equal(p.$('ed-password'), null, 'the closed page holds no form');
  assert.equal(kept().length, 1);
  const stored = JSON.stringify(session.data);
  assert.ok(!stored.includes(SECRET) && !stored.includes('demo@example.com'), 'sealed, not plain');
  const key = [...idb.stores.get('keys').values()][0];
  assert.equal(key.extractable, false);

  p = await open();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-username').value, 'demo@example.com');
  assert.equal(p.$('ed-password').value, SECRET);
  assert.equal(p.snack(), 'Your unsaved changes are back');
  p.$('ed-save').click();
  await saved();
  assert.equal(p.of('popup.edit-save')[0].fields.password, SECRET);
  assert.equal(kept().length, 0, 'gone once saved');
  assert.equal(idb.stores.get('keys').size, 0);
});

test('no message to the background carries the kept text', async () => {
  const p = await open();
  await typeLogin(p);
  await saved();
  p.closePage();
  const q = await open();
  assert.equal(q.$('ed-password').value, SECRET);
  const told = [...p.sent, ...q.sent].filter((m) => m.type !== 'popup.password-check');
  assert.ok(!JSON.stringify(told).includes(SECRET));
});

test('locked: only a line says so; Continue unlocks first', async () => {
  let p = await open();
  await typeLogin(p);
  p.closePage();
  await saved();
  let locked = true;
  // A soft lock: the page's logins are listed, and what needs the vault asks for the unlock.
  p = await openPopup(answers(table({
    'popup.state': () => ok({ ...STATE, locked, soft_locked: locked, items: [{ id: 'a1', title: 'Example', username: 'demo' }] }),
    'popup.unlock-password': (m) => { if (m.password !== 'demo master') return fail('bad_password'); locked = false; return ok({ locked: false }); },
  })), { session });
  assert.equal(p.view(), 'list');
  assert.equal(p.$('draft-tip').hidden, false);
  assert.equal(p.$('ed-password'), null);
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.view(), 'locked');
  assert.equal(p.$('ed-password'), null, 'nothing is opened before the unlock');
  p.$('master').value = 'demo master';
  p.$('unlock-form').dispatchEvent(new p.dom.window.Event('submit', { cancelable: true }));
  await saved();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-password').value, SECRET);
});

test('locked while typing: the form leaves the page, and is back after the unlock', async () => {
  let locked = false;
  const p = await openPopup(answers(table({
    'popup.state': () => ok({ ...STATE, locked }),
    'popup.unlock-password': () => { locked = false; return ok({ locked: false }); },
  })), { session });
  await typeLogin(p);
  await saved();
  locked = true;
  await p.tell({ type: 'lock_state', locked: true });
  assert.equal(p.view(), 'locked');
  p.$('master').value = 'demo master';
  p.$('unlock-form').dispatchEvent(new p.dom.window.Event('submit', { cancelable: true }));
  await saved();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-password').value, SECRET);
});

test('another tab, another site, another vault: nothing', async () => {
  const p = await open();
  await typeLogin(p);
  p.closePage();
  await saved();
  assert.equal((await open(STATE, { tab: { id: 2 } })).view(), 'list', 'another tab');
  const other = await open({ ...STATE, url: 'https://other.example/' }, { url: 'https://other.example/' });
  assert.equal(other.view(), 'list', 'another site');
  assert.equal(other.$('draft-tip').hidden, true);
  const vault = await open(STATE, {}, { 'popup.own-vaults': { vaults: [{ id: 'v1' }, { id: 'v2', active: true }] } });
  assert.equal(vault.view(), 'list', 'another vault');
  assert.equal((await open()).view(), 'edit', 'and still there where it belongs');
});

test('10 minutes later it is gone', async () => {
  const p = await open();
  await typeLogin(p);
  p.closePage();
  await saved();
  kept()[0].at -= 10 * 60_000;
  assert.equal((await open()).view(), 'list');
  assert.equal(kept().length, 0);
  assert.equal(idb.stores.get('keys').size, 0);
});

test('Esc, Back and Cancel ask first, but only when something was changed', async () => {
  const p = await open();
  p.$('add-login').click();
  await flush();
  p.key('Escape');
  await flush();
  assert.equal(p.view(), 'list', 'nothing typed: no question');

  await typeLogin(p);
  await saved();
  p.$('ed-cancel').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('discard-title').textContent, 'Discard your changes?');
  assert.equal(p.document.activeElement.id, 'discard-keep');
  p.$('discard-keep').click();
  await flush();
  assert.equal(p.$('ed-password').value, SECRET);
  assert.equal(p.$('discard-title'), null);
  p.$('edit-back').click();
  await flush();
  assert.ok(p.$('discard-ok'));
  p.key('Escape');
  await flush();
  assert.equal(p.$('discard-ok'), null, 'Esc on the question keeps editing');
  p.key('Escape');
  await flush();
  p.$('discard-ok').click();
  await saved();
  assert.equal(p.view(), 'list');
  assert.equal(kept().length, 0, 'discarded: gone');
  assert.equal((await open()).view(), 'list');
});

test('an existing login waits for a click, and only the changed fields are kept', async () => {
  const state = { ...STATE, items: [{ id: 'a1', title: 'Example', username: 'demo' }] };
  let p = await open(state);
  p.$('list').querySelector('button[title="More"]').click();
  p.$('row-edit').click();
  await flush();
  p.type('ed-notes', 'new note');
  await saved();
  p.closePage();
  await flush();
  p = await open(state);
  assert.equal(p.view(), 'list');
  assert.equal(p.$('draft-tip').hidden, false);
  assert.equal(p.of('popup.edit-get').length, 0, 'the app may ask the user first: not by itself');
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-notes').value, 'new note');
  assert.equal(p.$('ed-password').value, 'old');
});

test('a note comes back too; what was typed and removed again leaves nothing', async () => {
  let p = await open();
  p.menu('qa-note').click();
  await flush();
  p.type('qa-note-text', 'line one');
  await saved();
  assert.equal(kept().length, 1);
  p.type('qa-note-text', '');
  await saved();
  assert.equal(kept().length, 0);
  p.type('qa-note-text', 'line two');
  p.closePage();
  await saved();
  p = await open();
  assert.equal(p.view(), 'qa');
  assert.equal(p.$('qa-note-text').value, 'line two');
});
