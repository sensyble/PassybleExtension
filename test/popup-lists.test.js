// What the popup's lists say: notes in the search, more matches than shown, and a list that could not be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, answers, fail, flush, ok, openPopup } from './helpers/popup.js';

const NOTES = { items: [{ id: 'n1', title: 'Router recovery codes' }, { id: 'n2', title: 'Garden plan' }], vaults: [] };
const rows = (page, id) => [...page.$(id).children].filter((li) => li.dataset.id).map((li) => li.dataset.id);

test('a search under All finds secure notes by title', async () => {
  const page = await openPopup(answers({ 'popup.notes': NOTES, 'popup.search': { items: [] } }));
  assert.equal(page.of('popup.notes').length, 0, 'not read before they are needed');
  await page.search('r');
  assert.equal(page.$('notes').hidden, true, 'from 2 characters on');
  await page.search('codes rec');
  assert.equal(page.$('notes').hidden, false);
  assert.deepEqual(rows(page, 'notes-list'), ['n1']);
  assert.equal(page.$('results').hidden, true, 'no "No other logins match" beside a note that does');
  await page.search('');
  assert.equal(page.$('notes').hidden, true);
  await page.search('garden');
  await page.filter('logins');
  assert.equal(page.$('notes').hidden, true, 'not under a filter for logins');
});

test('more matches than the search answers with: said under the results', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `l${i}`, title: `Demo ${i}`, username: 'ann', domain: 'example.org' }));
  let truncated = true;
  const page = await openPopup(answers({ 'popup.search': () => ok({ items, truncated }) }));
  await page.search('demo');
  assert.equal(rows(page, 'result-list').length, 20);
  assert.equal(page.$('results').hidden, false);
  assert.equal(page.$('results-msg').hidden, false);
  assert.match(page.$('results-msg').textContent, /more matches/);
  truncated = false;
  await page.search('demo 1');
  assert.equal(page.$('results-msg').hidden, true);
});

test('cards, notes and typed items that could not be read: an error with Try again, never "nothing here"', async () => {
  for (const [type, list, filter, good] of [
    ['popup.forms', 'forms-list', 'cards', { cards: [{ id: 'x1', title: 'Demo card' }], identities: [] }],
    ['popup.notes', 'notes-list', 'notes', { items: [{ id: 'x1', title: 'Demo note' }] }],
    ['popup.items', 'typed-list', 'favorites', { items: [{ id: 'x1', kind: 'wifi', title: 'Demo net', favorite: true }] }],
  ]) {
    let broken = true;
    const page = await openPopup(answers({ [type]: () => (broken ? fail('timeout') : ok(good)) }));
    await page.filter(filter);
    const error = page.$(list).querySelector('.list-error');
    assert.match(error?.textContent || '', /Passyble didn't answer/, type);
    assert.equal(page.$('empty-state').hidden, true, type);
    broken = false;
    error.querySelector('button').click();
    await flush();
    assert.deepEqual(rows(page, list), ['x1'], type);
    assert.equal(page.$(list).querySelector('.list-error'), null);
  }
});

test('a locked vault: the list asks to unlock and is read again after it', async () => {
  let locked = true;
  const page = await openPopup(answers({
    'popup.notes': () => (locked ? fail('locked') : ok(NOTES)),
    'popup.unlock-password': () => { locked = false; return ok({ locked: false }); },
  }, { ...STATE, locked: true, soft_locked: true }));
  await page.filter('notes');
  const button = page.$('notes-list').querySelector('.list-error button');
  assert.equal(button.textContent, 'Unlock');
  button.click();
  await flush();
  assert.equal(page.view(), 'locked');
  page.$('master').value = 'demo master';
  page.$('unlock-form').dispatchEvent(new page.dom.window.Event('submit', { cancelable: true }));
  await flush();
  assert.equal(page.view(), 'list');
  assert.deepEqual(rows(page, 'notes-list'), ['n1', 'n2']);
});
