// The popup on a new tab, a browser page or a file (`no_site`): the whole vault, no site. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPopup, ok, fail, flush } from './helpers/popup.js';

const STATE = { url: 'chrome://newtab/', supported: false, no_site: true, locked: false, items: [], pending_otp: null, can_edit: true, can_notes: true,
  can_search: true, can_cards: true, can_note_list: true, can_typed: true, forms_copy_only: true };

const background = (state = STATE) => (msg) => ({
  'popup.state': ok(state),
  'popup.forms': ok({ cards: [{ id: 'card1', title: 'Demo card', last4: '4242' }], identities: [] }),
  'popup.notes': ok({ items: [{ id: 'note1', title: 'Demo note' }] }),
  'popup.items': ok({ items: [{ id: 'wifi1', kind: 'wifi', title: 'Demo network', detail: '' }] }),
  'popup.search': ok({ items: [{ id: 'l1', title: 'Demo login', username: 'demo', domain: 'example.com' }] }),
  'popup.copy-item': ok({ copied: true }),
})[msg.type];

test('the search is there at once and finds every kind; a login is copied, not filled', async () => {
  const page = await openPopup(background(), { url: STATE.url });
  const { $, document } = page;
  assert.equal($('search').closest('.search-row').hidden, false);
  assert.equal(document.activeElement, $('search'));
  assert.equal($('empty').textContent, 'No login form on this page');
  assert.equal($('search-vault').hidden, true);
  assert.equal($('add-login').hidden, true, 'the background says nothing about adding here');
  await page.search('demo');
  assert.equal($('empty-state').hidden, true);
  for (const id of ['l1', 'card1', 'note1', 'wifi1']) assert.ok(document.querySelector(`li[data-id="${id}"]`), id);
  assert.equal($('forms-why').hidden, true, 'the https line is for http pages');
  assert.deepEqual(page.of('popup.search')[0], { type: 'popup.search', query: 'demo' });
  document.querySelector('li[data-id="l1"] .item-main').click();
  await flush();
  assert.equal(page.of('popup.copy-item')[0].field, 'password');
  assert.equal(page.of('popup.fill-cross').length, 0);
});

test('the More menu: New note and Generate, no Scan QR; a filter lists its kind', async () => {
  const page = await openPopup(background(), { url: STATE.url });
  assert.equal(page.menu('menu-scan'), null);
  assert.ok(page.menu('menu-note'));
  page.$('menu-btn').click();
  page.$('filter').click();
  page.$('type-cards').click();
  await flush();
  assert.ok(page.document.querySelector('li[data-id="card1"]'));
  assert.equal(page.$('empty-state').hidden, true);
});

test('locked: the unlock form; no app: how to start it, as on a website', async () => {
  const locked = await openPopup(background({ url: STATE.url, supported: false, no_site: true, locked: true, can_unlock_inline: true }), { url: STATE.url });
  assert.equal(locked.view(), 'locked');
  const offline = await openPopup((msg) => (msg.type === 'popup.state' ? fail('agent_unavailable') : undefined), { url: STATE.url });
  assert.equal(offline.view(), 'offline');
});
