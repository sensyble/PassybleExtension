// "Open in Passyble" on cards, addresses, notes and other items, and "New item in Passyble" (E9). Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPopup, ok, flush } from './helpers/popup.js';

const STATE = { url: 'https://example.com/login', supported: true, locked: false, items: [], pending_otp: null, can_edit: true, can_search: true,
  can_cards: true, can_identities: true, can_note_list: true, can_typed: true, can_show_items: true, can_new_item: true };

const background = (state) => (msg) => ({
  'popup.state': ok(state),
  'popup.forms': ok({ cards: [{ id: 'card1', title: 'Demo card', brand: 'visa', last4: '4242', expiry_month: 1, expiry_year: 2030 }],
    identities: [{ id: 'adr1', title: 'Demo home', full_name: 'Demo Person', email: 'demo@example.com' }] }),
  'popup.notes': ok({ items: [{ id: 'note1', title: 'Demo note' }] }),
  'popup.items': ok({ items: [{ id: 'wifi1', kind: 'wifi', title: 'Demo network', detail: '' }] }),
})[msg.type];

const open = (page) => [...page.document.querySelectorAll('.popover [role="menuitem"]')].find((b) => b.textContent.trim() === 'Open in Passyble');

test('a card, an address, a note and a typed item each open in the app, which needs no page for them', async () => {
  const page = await openPopup(background(STATE));
  await page.search('demo');
  await flush();
  for (const id of ['card1', 'adr1', 'note1', 'wifi1']) {
    const row = page.document.querySelector(`li[data-id="${id}"]`);
    row.querySelector('[aria-haspopup="menu"]').click();
    open(page).click();
    await flush();
    assert.deepEqual(page.of('popup.show-item').at(-1), { type: 'popup.show-item', tabId: 1, id, any: true });
  }
  assert.equal(page.snack(), 'Opened in Passyble');
  page.menu('menu-new-in-app').click();
  await flush();
  assert.equal(page.of('popup.new-item').length, 1);
});

test('an app that can\'t, or the vault in this browser: no such entries', async () => {
  for (const state of [{ ...STATE, can_show_items: undefined, can_new_item: undefined }, { ...STATE, browser: true }]) {
    const page = await openPopup(background(state));
    await page.search('demo');
    await flush();
    assert.equal(page.document.querySelector('li[data-id="card1"] [aria-haspopup="menu"]'), null);
    assert.equal(page.document.querySelector('li[data-id="wifi1"] [aria-haspopup="menu"]'), null);
    assert.equal(page.menu('menu-new-in-app'), null);
  }
});
