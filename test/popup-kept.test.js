// The popup with the vault in this browser: that vault's sealed drafts keep the unsaved forms (background/local/kept.js),
// and its generator lists what was generated lately.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, answers, flush, ok, openPopup, wait } from './helpers/popup.js';
import { keptVault } from './helpers/kept.js';
import { fakeIndexedDb, sessionArea } from './helpers/session-area.js';
import { TAB_FORMS_KEY } from '../src/background/local/kept.js';

const SECRET = 'Demo-Pass-4711';
const LOGINS = [{ id: 'r1', title: 'Router', username: 'admin', password: 'demo-1', url: 'https://router.example/' }];
const CARD = { id: 'c1', kind: 'card', title: 'Router card', notes: '', username: '', password: '', urls: [], favorite: false, data: { cardholder_name: 'Ann', number: '4111111111111111' } };
const BROWSER = { ...STATE, browser: true, can_typed_edit: true };
const settle = async () => { await wait(350); await flush(); await flush(); };

beforeEach(() => { globalThis.indexedDB = fakeIndexedDb(); });
// All popups of a test run share one fake `chrome`: a draft the last popup still has to write would reach the next test's vault.
afterEach(settle);

const reads = (w) => ({
  'popup.search': { items: [{ id: 'r1', title: 'Router', username: 'admin', domain: 'router.example' }], vaults: [] },
  'popup.forms': { cards: [{ id: 'c1', title: 'Router card', last4: '1111', brand: 'visa' }], identities: [] },
  'popup.login-get': async () => ok(await w.local.loginItem('r1')),
  'popup.login-save': { id: 'r1' }, 'popup.edit-save': { id: 'n1' },
  'popup.typed-get': async () => ok(await w.local.typedItem('c1')),
  'popup.item-get': { id: 'c1', kind: 'card', title: 'Router card', fields: [], urls: [], notes: '' },
  'popup.typed-save': (m) => ok({ id: m.edit.id, kind: m.edit.kind }),
});
const open = (w, opts = {}, extra = {}, state = BROWSER) => {
  const rest = answers({ ...reads(w), ...extra }, state);
  return openPopup(async (msg) => (await w.answer(msg)) ?? rest(msg), { session: w.area, ...opts });
};
const drafts = async (w) => (await w.call('popup.draft-list', { tabId: 99 })).drafts;

async function typeLogin(p) {
  p.$('add-login').click();
  await flush();
  p.type('ed-username', 'demo@example.com');
  p.type('ed-password', SECRET);
}

async function editRow(p, id) {
  await p.search('router');
  p.document.querySelector(`li[data-id="${id}"] .actions button:last-child`).click();
  await flush();
  p.$('row-edit').click();
  await flush();
}

test('a new login closed before Save: only the vault keeps it, and it opens again by itself in its tab', async () => {
  const w = await keptVault();
  let p = await open(w);
  await typeLogin(p);
  p.closePage();
  await settle();
  assert.equal((await drafts(w)).length, 1);
  assert.deepEqual(Object.keys(w.area.data).filter((k) => k.startsWith('passFormDraft')), [], 'not in the tab\'s store as well');
  assert.ok(!JSON.stringify(w.area.data).includes(SECRET));

  p = await open(w);
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-password').value, SECRET);
  assert.equal(p.snack(), 'Your unsaved changes are back');
  p.type('ed-notes', 'and more');
  await settle();
  assert.equal((await drafts(w)).length, 1, 'the same draft goes on');
  p.$('ed-save').click();
  await settle();
  assert.equal(p.of('popup.edit-save')[0].fields.password, SECRET);
  assert.deepEqual(await drafts(w), [], 'gone once saved');
  assert.equal(p.$('draft-tip').hidden, true);
});

test('on another site or later it waits in a line, and goes on with its own website', async () => {
  const w = await keptVault();
  let p = await open(w);
  await typeLogin(p);
  p.closePage();
  await settle();
  p = await open(w, { url: 'https://other.example/' }, {}, { ...BROWSER, url: 'https://other.example/' });
  assert.equal(p.view(), 'list');
  assert.equal(p.$('draft-tip').hidden, false);
  assert.equal(p.$('draft-tip-text').textContent, 'You have unsaved changes: example.com');
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-title').value, 'example.com');
  assert.deepEqual([...p.document.querySelectorAll('.ed-url-row input')].map((i) => i.value), ['https://example.com'], 'not the site of the tab it is opened in');
  p.closePage();
  await settle();
  w.area.data[TAB_FORMS_KEY][1].at -= 11 * 60_000;
  assert.equal((await open(w)).view(), 'list', 'after 10 minutes not by itself');
});

test('locked: a line says so without a title, and it goes on after the unlock', async () => {
  const w = await keptVault();
  let p = await open(w);
  await typeLogin(p);
  p.closePage();
  await settle();
  await w.local.lock();
  const state = () => ok({ ...BROWSER, locked: w.local._locked, soft_locked: w.local._locked, items: [{ id: 'r1', title: 'Router', username: 'admin' }] });
  p = await open(w, {}, { 'popup.state': state, 'popup.unlock-password': async (m) => { await w.local.unlock(m.password); return ok({ locked: false }); } });
  assert.equal(p.$('draft-tip-text').textContent, 'You have unsaved changes');
  assert.equal(p.$('draft-tip').hidden, false);
  p.$('draft-tip-continue').click();
  await flush();
  p.$('master').value = 'demo master';
  p.$('unlock-form').dispatchEvent(new p.dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-password').value, SECRET);
});

test('a lock while typing: the last changes are back after the unlock', async () => {
  const w = await keptVault();
  const p = await open(w, {}, { 'popup.state': () => ok({ ...BROWSER, locked: w.local._locked }),
    'popup.unlock-password': async (m) => { await w.local.unlock(m.password); return ok({ locked: false }); } });
  await typeLogin(p);
  await settle();
  await w.local.lock();
  await p.tell({ type: 'lock_state', locked: true });
  assert.equal(p.view(), 'locked');
  assert.equal(p.snack(), '', 'the put after the lock fails without a word');
  p.$('master').value = 'demo master';
  p.$('unlock-form').dispatchEvent(new p.dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(p.$('ed-password')?.value, SECRET);
});

test('an item with unsaved changes asks before its editor opens, and one password is enough', async () => {
  const w = await keptVault({ logins: LOGINS, verify: true });
  await w.call('popup.draft-put', { form: 'f1', draft: { id: '', vault: '', item_id: 'r1', kind: 'login', title: 'Router', base: { notes: '', password: 'demo-1' }, mine: { notes: 'attic', password: 'demo-2' } } });
  let p = await open(w);
  assert.equal(p.view(), 'list', 'an item is never opened by itself');
  await editRow(p, 'r1');
  assert.equal(p.view(), 'qa');
  assert.match(p.$('qa-body').textContent, /You have unsaved changesThey are from .+ If you discard them, you edit the saved version\./);
  assert.equal(p.of('popup.login-get').length, 0, 'nothing is read before the answer');
  p.key('Escape');
  await flush();
  assert.equal(p.view(), 'list');
  assert.equal((await drafts(w)).length, 1);

  await editRow(p, 'r1');
  p.$('qa-draft-continue').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.deepEqual([p.$('ed-notes').value, p.$('ed-password').value, p.$('ed-username').value], ['attic', 'demo-2', 'admin']);
  assert.equal(w.asked, 1);
  p.$('ed-save').click();
  await settle();
  assert.deepEqual([p.of('popup.login-save')[0].id, p.of('popup.login-save')[0].fields.password], ['r1', 'demo-2']);
  assert.deepEqual(await drafts(w), []);
});

test('Discard opens the saved version', async () => {
  const w = await keptVault({ logins: LOGINS });
  await w.call('popup.draft-put', { form: 'f1', draft: { id: '', vault: '', item_id: 'r1', kind: 'login', title: 'Router', base: { notes: '' }, mine: { notes: 'attic' } } });
  const p = await open(w);
  await editRow(p, 'r1');
  p.$('qa-draft-discard').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-notes').value, '');
  assert.deepEqual(await drafts(w), []);
});

test('the item changed meanwhile: the saved value stays unless the user takes their own', async () => {
  const w = await keptVault({ logins: LOGINS });
  const draft = { id: '', vault: '', item_id: 'r1', kind: 'login', title: 'Router', base: { password: 'demo-0', username: 'admin' }, mine: { password: 'demo-2', username: 'root' } };
  await w.call('popup.draft-put', { form: 'f1', draft });
  const p = await open(w);
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.$('discard-title').textContent, 'This item was changed meanwhile');
  assert.equal(p.$('discard-text').textContent, 'You changed this too: Password. Choose which one stays in the form.');
  assert.deepEqual([p.$('ed-password').value, p.$('ed-username').value], ['demo-1', 'root']);
  p.$('discard-ok').click();
  await flush();
  assert.equal(p.$('ed-password').value, 'demo-2');
});

test('a login left unsaved in the editor comes back as that login, on whatever page', async () => {
  const w = await keptVault({ logins: LOGINS });
  let p = await open(w);
  await editRow(p, 'r1');
  p.type('ed-title', 'Half typed');
  p.closePage();
  await settle();
  p = await open(w, { url: 'https://other.example/' });
  assert.equal(p.view(), 'list');
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.$('ed-title').value, 'Half typed');
  assert.equal(p.$('ed-username').value, 'admin', 'the rest is the saved login');
  p.$('ed-save').click();
  await settle();
  assert.equal(p.of('popup.login-save')[0].id, 'r1');
  assert.deepEqual(await drafts(w), []);
});

const submit = (p, form) => form.dispatchEvent(new p.dom.window.Event('submit', { bubbles: true, cancelable: true }));

test('the question which value stays: Enter, Esc, Back and closing the popup decide nothing and lose nothing', async () => {
  const w = await keptVault({ logins: LOGINS });
  const draft = { id: '', vault: '', item_id: 'r1', kind: 'login', title: 'Router', base: { password: 'demo-0' }, mine: { password: 'demo-2' } };
  const { id } = await w.call('popup.draft-put', { form: 'f1', draft });
  const mine = async () => (await w.call('popup.draft-open', { id })).draft.mine;
  let p = await open(w);
  p.$('draft-tip-continue').click();
  await flush();
  const asked = (what) => {
    assert.equal(p.view(), 'edit', what);
    assert.equal(p.$('discard-title').textContent, 'This item was changed meanwhile', what);
    assert.equal(p.document.activeElement.id, 'discard-keep', what);
  };
  p.$('ed-title').focus();
  submit(p, p.$('ed-title').closest('form'));
  await settle();
  asked('Enter');
  assert.equal(p.of('popup.login-save').length, 0);
  p.$('ed-title').focus();
  p.key('Escape');
  await settle();
  asked('Esc');
  p.$('edit-back').click();
  await settle();
  asked('Back');
  p.type('ed-notes', 'typed beside the question');
  await settle();
  p.closePage();
  await settle();
  assert.deepEqual(await mine(), { password: 'demo-2' }, 'kept as it was');

  p = await open(w);
  p.$('draft-tip-continue').click();
  await flush();
  asked('asked again');
  p.$('discard-ok').click();
  await flush();
  submit(p, p.$('ed-title').closest('form'));
  await settle();
  assert.deepEqual(p.of('popup.login-save').map((m) => m.fields), [{ password: 'demo-2' }]);
  assert.deepEqual(await drafts(w), []);
});

test('the same in a card, and Enter does not save while "Discard your changes?" stands', async () => {
  const w = await keptVault({ typed: [CARD] });
  await w.call('popup.draft-put', { form: 'f1', draft: { id: '', vault: '', item_id: 'c1', kind: 'card', title: 'Router card',
    base: { 'f:card.cardholder_name': 'Old' }, mine: { 'f:card.cardholder_name': 'Mine' } } });
  const p = await open(w);
  p.$('draft-tip-continue').click();
  await flush();
  assert.ok(p.$('discard-ok'));
  submit(p, p.$('ti-form'));
  await settle();
  p.key('Escape');
  await settle();
  assert.equal(p.of('popup.typed-save').length, 0);
  assert.equal(p.document.activeElement.id, 'discard-keep');
  assert.equal((await drafts(w)).length, 1);
  p.$('discard-ok').click();
  await flush();
  assert.equal(p.$('ti-f-card-cardholder-name').value, 'Mine');

  p.$('ti-cancel').click();
  await flush();
  assert.equal(p.$('discard-title').textContent, 'Discard your changes?');
  submit(p, p.$('ti-form'));
  await flush();
  assert.equal(p.of('popup.typed-save').length, 0);
  p.key('Escape');
  await flush();
  assert.equal(p.$('discard-title'), null, 'Esc still means: keep editing');
});

test('the password changed meanwhile and only the title was typed: Save sends only the title', async () => {
  const w = await keptVault({ logins: LOGINS });
  const versions = { r1: 100 };
  const extra = { 'popup.item-version': (m) => ok({ updated_at: versions[m.id] }) };
  let p = await open(w, {}, extra);
  await editRow(p, 'r1');
  p.type('ed-title', 'Attic router');
  await settle();
  p.closePage();
  versions.r1 = 200;
  await w.local.withAgent(async (agent) => { agent.vault.logins[0].password = 'demo-new-2'; agent._write(); });
  p = await open(w, {}, extra);
  p.$('draft-tip-continue').click();
  await flush();
  assert.deepEqual([p.$('ed-title').value, p.$('ed-password').value, p.$('discard-ok')], ['Attic router', 'demo-new-2', null], 'nothing to ask');
  p.$('ed-save').click();
  await settle();
  assert.deepEqual(p.of('popup.login-save').map((m) => m.fields), [{ title: 'Attic router' }]);
});

test('"Show new version" ends the draft, and a restored form hears of a change too', async () => {
  const w = await keptVault({ logins: LOGINS });
  const versions = { r1: 100 };
  const extra = { 'popup.item-version': (m) => ok({ updated_at: versions[m.id] }) };
  await w.call('popup.draft-put', { form: 'f1', draft: { id: '', vault: '', item_id: 'r1', kind: 'login', title: 'Router', base: { notes: '' }, mine: { notes: 'attic' } } });
  const p = await open(w, {}, extra);
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.$('ed-notes').value, 'attic');
  versions.r1 = 200;
  await w.local.withAgent(async (agent) => { agent.vault.logins[0].password = 'demo-new-2'; agent._write(); });
  await p.tell({ type: 'vault_changed' });
  assert.equal(p.$('changed-tip').hidden, false);
  assert.equal(p.$('ed-notes').value, 'attic');
  p.$('changed-tip-show').click();
  await settle();
  assert.equal(p.view(), 'edit');
  assert.deepEqual([p.$('ed-notes').value, p.$('ed-password').value], ['', 'demo-new-2']);
  assert.deepEqual(await drafts(w), []);
});

test('a card and a note come back in their own forms', async () => {
  const w = await keptVault({ typed: [CARD] });
  let p = await open(w);
  await editRow(p, 'c1');
  p.$('ti-f-card-cardholder-name').value = 'Ann Demo';
  p.$('ti-f-card-cardholder-name').dispatchEvent(new p.dom.window.Event('input', { bubbles: true }));
  await settle();
  p.closePage();
  p = await open(w);
  p.$('draft-tip-continue').click();
  await flush();
  assert.equal(p.view(), 'item');
  assert.deepEqual([p.$('ti-f-card-cardholder-name').value, p.$('ti-f-card-number').value], ['Ann Demo', '4111111111111111']);
  p.$('ti-form').dispatchEvent(new p.dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(await drafts(w), []);

  p = await open(w);
  p.menu('qa-note').click();
  await flush();
  p.type('qa-note-text', 'line one');
  p.closePage();
  await settle();
  p = await open(w);
  assert.equal(p.view(), 'qa');
  assert.equal(p.$('qa-note-text').value, 'line one');
  p.type('qa-note-text', '');
  await settle();
  assert.deepEqual(await drafts(w), [], 'typed and removed again');
});

test('several: the line lists them, and one is thrown away only after a question', async () => {
  const w = await keptVault({ logins: LOGINS });
  for (const [form, title] of [['a', 'Alpha'], ['b', 'Beta']]) {
    await w.call('popup.draft-put', { form, draft: { id: '', vault: '', item_id: '', kind: 'login', title, base: {}, mine: { title } } });
  }
  const p = await open(w);
  assert.equal(p.$('draft-list').hidden, true);
  p.$('draft-tip-continue').click();
  await flush();
  const titles = () => [...p.document.querySelectorAll('.draft-title')].map((n) => n.textContent);
  assert.deepEqual(titles().sort(), ['Alpha', 'Beta']);
  const line = [...p.document.querySelectorAll('#draft-list li')].find((li) => li.textContent.includes('Alpha'));
  assert.match(line.textContent, /Not saved yet/);
  line.querySelector('.icon-btn').click();
  await flush();
  assert.equal(p.$('discard-title').textContent, 'Discard your changes?');
  p.$('discard-keep').click();
  await flush();
  assert.equal((await drafts(w)).length, 2);
  line.querySelector('.icon-btn').click();
  await flush();
  p.$('discard-ok').click();
  await flush();
  assert.deepEqual((await drafts(w)).map((d) => d.title), ['Beta']);
  assert.equal(p.$('draft-tip-text').textContent, 'You have unsaved changes: Beta');
});

test('a private window: nothing goes to the vault\'s file, the tab keeps it for 10 minutes as before', async () => {
  const w = await keptVault();
  const p = await open(w, { tab: { incognito: true } });
  await typeLogin(p);
  p.closePage();
  await settle();
  assert.deepEqual(await drafts(w), []);
  assert.equal((await open(w, { tab: { incognito: true } })).$('ed-password').value, SECRET);
});

test('Recently generated: listed without a password; Show, Copy, Save as login and Clear all', async () => {
  const w = await keptVault({ logins: [{ ...LOGINS[0], password: 'Gen-Saved-1' }], verify: true });
  await w.used('Gen-Saved-1', 'https://router.example/');
  await w.used('Gen-Lost-22', 'https://shop.example/join');
  await w.used('Gen-Lost-33');
  const p = await open(w);
  p.menu('menu-generate').click();
  await flush();
  const rows = () => [...p.document.querySelectorAll('.gen-row')];
  assert.equal(p.$('gen-recent-title').textContent, 'Recently generated');
  assert.equal(rows().length, 3);
  assert.ok(!p.$('gen-recent').textContent.includes('Gen-'), 'no password on screen');
  assert.ok(!JSON.stringify(await w.call('popup.generated-list')).includes('Gen-'), 'nor in the list itself');
  assert.match(rows()[0].textContent, /No website/);
  assert.match(rows()[2].textContent, /router\.example.*Saved in Router/);
  assert.equal(rows()[2].querySelector('.gen-save'), null, 'it is saved already');

  const [eye, copyBtn, remove] = rows()[1].querySelectorAll('.icon-btn');
  assert.equal(eye.title, 'Show password: shop.example');
  eye.click();
  await flush();
  assert.equal(rows()[1].querySelector('.gen-secret').textContent, 'Gen-Lost-22');
  assert.equal(w.asked, 1, 'each use confirmed: Show asks');
  copyBtn.click();
  await flush();
  assert.equal(p.state.clipboard.at(-1), 'Gen-Lost-22');
  assert.equal(w.asked, 2, 'and so does Copy');
  assert.equal(p.of('clipboard.copied').at(-1).generated, true, 'cleared after 45 s');

  rows()[1].querySelector('.gen-save').click();
  await flush();
  assert.equal(p.view(), 'edit');
  assert.deepEqual([p.$('ed-password').value, p.$('ed-title').value], ['Gen-Lost-22', 'shop.example'], 'for the site it was made for');
  p.$('ed-cancel').click();
  await flush();
  p.$('discard-ok').click();
  await settle();

  p.menu('menu-generate').click();
  await flush();
  rows()[0].querySelectorAll('.icon-btn')[2].click();
  await flush();
  assert.equal(rows().length, 2);
  assert.ok(remove);
  p.$('gen-clear').click();
  await flush();
  assert.equal(p.$('discard-title').textContent, 'Clear recently generated passwords?');
  assert.ok(p.$('discard-ok').classList.contains('danger-fill'));
  p.$('discard-ok').click();
  await flush();
  assert.equal(p.$('gen-recent').hidden, true);
  assert.deepEqual((await w.call('popup.generated-list')).generated, []);
});

test('Recently generated is not there with the Passyble app, whose own list has them', async () => {
  const p = await openPopup(answers({}), { session: sessionArea() });
  p.menu('menu-generate').click();
  await flush();
  assert.equal(p.$('gen-recent'), null);
  assert.equal(p.of('popup.generated-list').length, 0);
});
