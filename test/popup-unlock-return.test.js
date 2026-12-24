// The unlock form stands in for an action started in a form: the form is still there after Cancel, a wrong turn or a refused save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, answers, fail, flush, ok, openPopup } from './helpers/popup.js';

async function filledEditor(extra = {}) {
  let locked = true;
  const page = await openPopup(answers({
    'popup.edit-save': () => (locked ? fail('locked') : ok({ id: 'new' })),
    'popup.unlock-password': () => { locked = false; return ok({ locked: false }); },
    ...extra,
  }));
  page.$('add-login').click();
  await flush();
  page.type('ed-username', 'demo@example.com');
  page.type('ed-password', 'Demo-Passw0rd-1');
  page.$('ed-save').click();
  await flush();
  assert.equal(page.view(), 'locked');
  return page;
}

test('Save on a locked vault, then Cancel (button or Esc): back in the filled form', async () => {
  for (const cancel of [(p) => p.$('unlock-cancel').click(), (p) => p.key('Escape')]) {
    const page = await filledEditor();
    cancel(page);
    await flush();
    assert.equal(page.view(), 'edit');
    assert.equal(page.$('ed-username').value, 'demo@example.com');
    assert.equal(page.$('ed-password').value, 'Demo-Passw0rd-1');
    assert.equal(page.$('ed-save').disabled, false);
  }
});

test('Save refused after the unlock: the form keeps what was typed', async () => {
  let calls = 0;
  const page = await filledEditor({ 'popup.edit-save': () => (++calls === 1 ? fail('locked') : fail('rate_limited')) });
  page.$('master').value = 'demo master';
  page.$('unlock-form').dispatchEvent(new page.dom.window.Event('submit', { cancelable: true }));
  await flush();
  assert.equal(calls, 2);
  assert.equal(page.view(), 'edit');
  assert.equal(page.$('ed-username').value, 'demo@example.com');
});

test('moving a login after the unlock sends its id', async () => {
  const home = { id: 'home', name: '', home: true, can_edit: true };
  const two = { id: 'two', name: 'Second', home: false, can_edit: true };
  let locked = true;
  const page = await openPopup(answers({
    'popup.vaults': { vaults: [home, two].map((v) => ({ ...v, open: true, error: null })) },
    'popup.edit-get': { id: 'l1', title: 'Demo', username: 'ann', password: 'x', urls: [], vault: home },
    'popup.edit-save': () => (locked ? fail('locked') : ok({ id: 'l1' })),
    'popup.edit-move': { id: 'l1' },
    'popup.unlock-password': () => { locked = false; return ok({ locked: false }); },
  }, { ...STATE, can_move: true, can_vaults: true, vaults: [home, two], items: [{ id: 'l1', title: 'Demo', username: 'ann', vault_id: 'home' }] }));
  page.$('list').querySelector('button[title="More"]').click();
  page.$('row-edit').click();
  await flush();
  page.$('ed-vault').value = 'two';
  page.$('ed-save').click();
  await flush();
  page.$('ed-move-ok')?.click();
  await flush();
  page.$('master').value = 'demo master';
  page.$('unlock-form').dispatchEvent(new page.dom.window.Event('submit', { cancelable: true }));
  await flush();
  assert.deepEqual(page.of('popup.edit-move').map((m) => [m.id, m.vault]), [['l1', 'two']]);
});

test('a typed item\'s form stays behind the unlock form; a value shown there is masked', async () => {
  const item = { id: 'w1', kind: 'wifi', title: 'Home', urls: [], notes: '', attachments: [], fields: [{ name: 'password', secret: true }, { name: 'wifi.ssid', value: 'Net', secret: false }] };
  let locked = false;
  const page = await openPopup(answers({
    'popup.items': { items: [{ id: 'w1', kind: 'wifi', title: 'Home', detail: 'Net' }], vaults: [] },
    'popup.item-get': item,
    'popup.item-reveal': (msg) => (locked || msg.copy ? fail('locked') : ok({ value: 'demo-wifi-pass' })),
    'popup.typed-get': () => (locked ? fail('locked') : ok(item)),
    'popup.typed-save': () => fail('locked'),
  }, { ...STATE, browser: true, can_typed_edit: true }));
  await page.filter('wifi');
  page.$('typed-list').querySelector('.item-main').click();
  await flush();
  page.$('item-body').querySelector('button[title="Show Password"]').click();
  await flush();
  assert.match(page.$('item-body').textContent, /demo-wifi-pass/);
  page.$('item-body').querySelector('button[title="Copy Password"]').click();
  await flush();
  assert.equal(page.view(), 'locked');
  assert.doesNotMatch(page.$('item-body').textContent, /demo-wifi-pass/);
  page.$('unlock-cancel').click();
  await flush();
  assert.equal(page.view(), 'item');
  locked = false;
  page.$('ti-edit').click();
  await flush();
  page.type('ti-title', 'Home network');
  page.$('ti-save').click();
  await flush();
  assert.equal(page.view(), 'locked');
  page.$('unlock-cancel').click();
  await flush();
  assert.equal(page.view(), 'item');
  assert.equal(page.$('ti-title').value, 'Home network');
});
