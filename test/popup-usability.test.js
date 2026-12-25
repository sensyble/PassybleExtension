// Small things that made the popup look broken: an error out of view, a word that is no text, a lost focus, an empty list that
// says nothing. The real popup in jsdom, demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail, flush, ok, openPopup, wait } from './helpers/popup.js';
import { sessionArea } from './helpers/session-area.js';

const HERE = [{ id: 'a', title: 'Alpha', username: 'ann' }];
const STATE = { url: 'https://example.com/login', supported: true, locked: false, items: HERE, can_edit: true, can_search: true, can_cards: true,
  can_identities: true, can_note_list: true, can_typed: true };
const BROWSER = { ...STATE, browser: true, can_typed_edit: true };
const SOFT = { ...BROWSER, locked: true, soft_locked: true, can_unlock_inline: true };
const HOST_MISSING = fail('agent_unavailable', 'Specified native messaging host not found.');
const VAULT = { supported: true, mode: null, host: 'missing', app_installed: false, app_gone: false, has_vault: false };

const background = (state, over = {}) => (msg) => {
  if (over[msg.type]) return over[msg.type](msg);
  switch (msg.type) {
    case 'popup.state': return ok(state);
    case 'popup.forms': return ok({ cards: [], identities: [] });
    case 'popup.notes':
    case 'popup.items':
    case 'popup.search': return ok({ items: [] });
    case 'popup.unlock-options': return ok({ inline: true, locked: true, hello: false });
    default: return undefined;
  }
};

async function newItem(p, kind) {
  p.$('menu-btn').click();
  p.$('menu-new-item').click();
  await flush();
  if (!kind) return;
  p.$('ti-picker').querySelector(`button[data-kind="${kind}"]`).click();
  await flush();
}
const save = async (p) => { p.$('ti-form').dispatchEvent(new Event('submit', { cancelable: true })); await flush(); };
const typeIn = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); };
const press = (node, key) => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  node.dispatchEvent(e);
  return e;
};

test('Save on an empty item: said above the buttons, on the field that would do; it goes with the first letter', async () => {
  for (const [kind, field] of [['card', 'card-number'], ['identity', 'identity-first-name'], ['bank_account', 'bank-bank-name'], ['wifi', 'wifi-ssid']]) {
    const p = await openPopup(background(BROWSER));
    await newItem(p, kind);
    await save(p);
    const msg = p.$('ti-msg');
    assert.equal(msg.textContent, 'Fill in at least one field', kind);
    assert.equal(msg.getAttribute('role'), 'alert');
    assert.equal(msg.closest('.ed-scroll'), null, 'not in the part that scrolls');
    assert.ok(msg.nextElementSibling.matches('.ed-actions'), 'right above Cancel and Save');
    const input = p.$(`ti-f-${field}`);
    assert.equal(p.document.activeElement, input, kind);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.ok(input.getAttribute('aria-describedby').split(' ').includes('ti-msg'));
    assert.equal(p.of('popup.typed-save').length, 0);
    typeIn(input, 'x');
    assert.equal(msg.textContent, '');
    assert.equal(input.hasAttribute('aria-invalid'), false);
    assert.equal((input.getAttribute('aria-describedby') || '').includes('ti-msg'), false);
  }
});

test('something is filled in, but nothing to list the item by: both fields that would do are named', async () => {
  const p = await openPopup(background(BROWSER));
  await newItem(p, 'card');
  typeIn(p.$('ti-f-card-cardholder-name'), 'Ann Demo');
  await save(p);
  assert.equal(p.$('ti-msg').textContent, 'Fill in “Title” or “Card number”');
  assert.equal(p.document.activeElement, p.$('ti-f-card-number'));
});

test('a bad expiry year: the same place, the field focused', async () => {
  const p = await openPopup(background(BROWSER));
  await newItem(p, 'card');
  typeIn(p.$('ti-title'), 'Demo');
  typeIn(p.$('ti-f-card-expiry-year'), '203');
  await save(p);
  assert.match(p.$('ti-msg').textContent, /^Enter the expiry year/);
  assert.equal(p.document.activeElement, p.$('ti-f-card-expiry-year'));
  assert.equal(p.$('ti-msg').closest('.ed-scroll'), null);
});

test('a card number that can\'t be right: a hint once the field is left, and Save still saves', async () => {
  const p = await openPopup(background(BROWSER, { 'popup.typed-save': () => ok({ id: 'c1' }), 'popup.item-get': () => ok({ id: 'c1', kind: 'card', title: 'x', fields: [], urls: [], notes: '' }) }));
  await newItem(p, 'card');
  const number = p.$('ti-f-card-number');
  const hint = p.$('ti-f-card-number-hint');
  const leave = () => number.dispatchEvent(new Event('change', { bubbles: true }));
  typeIn(number, '1234');
  assert.equal(hint.textContent, '', 'not while typing');
  leave();
  assert.equal(hint.textContent, 'This card number looks wrong. You can save it anyway.');
  assert.equal(hint.getAttribute('role'), 'status');
  assert.equal(number.hasAttribute('aria-invalid'), false, 'no error');
  typeIn(number, '4111 1111 1111 1111');
  assert.equal(hint.textContent, '');
  leave();
  assert.equal(hint.textContent, '');
  typeIn(number, '1234');
  leave();
  await save(p);
  assert.equal(p.of('popup.typed-save')[0].edit.data.number, '1234');
});

test('the identity form: one field called Title', async () => {
  const p = await openPopup(background(BROWSER));
  await newItem(p, 'identity');
  const labels = [...p.$('ti-form').querySelectorAll('.ed-label')].map((n) => n.textContent);
  assert.equal(labels.filter((l) => l === 'Title').length, 1);
  assert.ok(labels.includes('Salutation'));
});

test('the New item list: arrow keys, Home and End', async () => {
  const p = await openPopup(background(BROWSER));
  await newItem(p);
  const rows = [...p.$('ti-picker').querySelectorAll('button')];
  const on = () => rows.indexOf(p.document.activeElement);
  assert.equal(on(), 0);
  assert.equal(press(rows[0], 'ArrowDown').defaultPrevented, true);
  assert.equal(on(), 1);
  press(rows[1], 'ArrowUp');
  press(rows[0], 'ArrowUp');
  assert.equal(on(), rows.length - 1, 'round the end');
  press(rows.at(-1), 'ArrowDown');
  assert.equal(on(), 0);
  press(rows[0], 'End');
  assert.equal(on(), rows.length - 1);
  press(rows.at(-1), 'Home');
  assert.equal(on(), 0);
  assert.equal(press(rows[0], 'Enter').defaultPrevented, false, 'Enter still clicks the row');
});

test('a weak password without the "use a strong one" button: its reasons only, never the word null', async () => {
  const p = await openPopup(background(STATE, {
    'popup.password-check': () => ok({ score: 2, issues: [{ code: 'short', severity: 'low', min_length: 12 }] }),
  }));
  p.$('add-login').click();
  await flush();
  typeIn(p.$('ed-password'), 'demo-pass');
  await wait(700);
  await flush();
  assert.equal(p.$('ed-use-strong'), null);
  assert.equal(p.$('ed-check').textContent, p.$('ed-check').querySelector('.ed-issues').textContent);
});

test('a login with nothing in it is not saved; one with a password alone is', async () => {
  const p = await openPopup(background({ ...STATE, no_site: true, url: '', items: [], can_add: true }), { url: 'chrome://newtab/' });
  p.$('add-login').click();
  await flush();
  p.$('ed-title').value = '';
  p.$('ed-save').click();
  await flush();
  assert.equal(p.of('popup.edit-save').length, 0);
  assert.equal(p.view(), 'edit');
  assert.equal(p.$('ed-msg').textContent, 'Fill in at least one field');
  assert.equal(p.document.activeElement, p.$('ed-title'));
  typeIn(p.$('ed-password'), 'demo-pass-1');
  assert.equal(p.$('ed-msg').textContent, '');
  p.$('ed-save').click();
  await flush();
  assert.equal(p.of('popup.edit-save').length, 1);
});

test('the generator\'s options are scrolled into view', async () => {
  const p = await openPopup(background(STATE, { 'popup.generate': () => ok({ password: 'Demo-1234-demo' }) }));
  const seen = [];
  p.dom.window.Element.prototype.scrollIntoView = function scrollIntoView(o) { seen.push([this.id, o?.block]); };
  p.$('add-login').click();
  await flush();
  p.$('ed-gen-toggle').click();
  await flush();
  assert.deepEqual(seen.at(-1), [p.$('ed-gen-toggle').getAttribute('aria-controls'), 'nearest']);
});

test('Escape from the login form: the focus is in the search again', async () => {
  const p = await openPopup(background(STATE));
  p.$('add-login').click();
  await flush();
  p.key('Escape');
  await flush();
  assert.equal(p.view(), 'list');
  assert.equal(p.document.activeElement, p.$('search'));
});

test('neither the app nor a vault: a vault can be made, nothing "can\'t be reached"', async () => {
  const p = await openPopup(background(null, { 'popup.state': () => HOST_MISSING, 'vault.state': () => ok(VAULT) }), { session: sessionArea() });
  assert.equal(p.view(), 'novault');
  assert.equal(p.document.activeElement, p.$('novault-create'));
  p.$('novault-create').click();
  await flush();
  assert.match(p.state.tabs[0].url, /welcome\.html#create$/);
});

test('the app was here and is gone, or answers badly for once: said as before', async () => {
  for (const vault of [{ ...VAULT, mode: 'app', app_gone: true }, { ...VAULT, mode: 'app', host: 'present', app_installed: true }]) {
    const p = await openPopup(background(null, { 'popup.state': () => HOST_MISSING, 'vault.state': () => ok(vault) }), { session: sessionArea() });
    assert.equal(p.view(), 'offline');
    assert.equal(p.$('browser-vault').textContent.trim(), 'Use a browser vault instead');
  }
});

test('no app, but a vault in this browser: one click opens it again, no setup guide', async () => {
  let mode = 'app';
  const p = await openPopup(background(null, {
    'popup.state': () => (mode === 'browser' ? ok(BROWSER) : HOST_MISSING),
    'vault.state': () => ok({ ...VAULT, mode, has_vault: true }),
    'vault.set-mode': (msg) => { mode = msg.mode; return ok({ ...VAULT, mode, has_vault: true }); },
  }), { session: sessionArea() });
  assert.equal(p.view(), 'offline');
  const button = p.$('browser-vault');
  assert.equal(button.textContent.trim(), 'Use the vault in this browser');
  assert.ok(button.classList.contains('primary'));
  assert.equal(p.$('view-offline').querySelectorAll('.btn.primary:not([hidden])').length, 1);
  assert.equal(p.document.activeElement, button);
  button.click();
  await flush();
  assert.equal(p.view(), 'list');
  assert.equal(p.state.tabs.length, 0);
});

test('Filter "Logins" with none for this site: how to get at the others', async () => {
  const p = await openPopup(background({ ...STATE, items: [] }));
  p.$('filter').click();
  p.$('type-logins').click();
  await flush();
  assert.equal(p.$('empty').textContent, 'No logins for example.com');
  assert.equal(p.$('empty-text').textContent, 'Type at least 2 characters to find a login');
  assert.equal(p.$('search-vault').hidden, false);
  p.$('search-vault').click();
  assert.equal(p.document.activeElement, p.$('search'));
  await p.search('al');
  assert.equal(p.of('popup.search').at(-1).tabId, 1, 'still this page\'s popup');
});

test('Enter in the search of a locked list opens the unlock form without submitting it', async () => {
  const p = await openPopup(background(SOFT));
  const e = press(p.$('search'), 'Enter');
  await flush();
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.view(), 'locked');
  assert.equal(p.$('unlock-msg').textContent, '');
});

test('a locked list says so, with Unlock; the list stays, and the line goes with the lock', async () => {
  const p = await openPopup(background(SOFT, { 'popup.unlock-password': () => ok({}) }));
  assert.equal(p.view(), 'list');
  assert.equal(p.$('locked-tip').hidden, false);
  assert.match(p.$('locked-tip').textContent, /Passyble is locked/);
  assert.equal(p.$('list').children.length, 1);
  p.$('locked-tip-unlock').click();
  await flush();
  assert.equal(p.view(), 'locked');
  p.$('unlock-cancel').click();
  await flush();
  assert.equal(p.$('locked-tip').hidden, false);
  assert.equal(p.document.activeElement, p.$('search'));
  const open = await openPopup(background(BROWSER));
  assert.equal(open.$('locked-tip').hidden, true);
});

test('"Fill on this page" where there is no form: the popup says it; a refusal stays quiet', async () => {
  const found = { 'popup.search': () => ok({ items: [{ id: 'o', title: 'Other', username: 'x', domain: 'other.test' }] }) };
  for (const [error, text] of [
    [{ code: 'internal', message: 'No login form', reason: 'no_login_form' }, 'No login form found on this page'],
    [{ code: 'internal', message: 'Nothing filled', reason: 'not_filled' }, "Couldn't fill this form. Copy from the Passyble popup instead."],
    [undefined, ''],
  ]) {
    const p = await openPopup(background({ ...BROWSER, items: [] }, { ...found, 'popup.fill-cross': () => ok({ ok: false, error }) }));
    await p.search('other');
    p.document.querySelector('#result-list button.item-main').click();
    await flush();
    assert.equal(p.of('popup.fill-cross').length, 1);
    assert.equal(p.snack(), text);
    assert.equal(p.state.closed, false);
  }
});
