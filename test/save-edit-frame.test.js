// The save banner's edit frames (real src/save/edit.html + edit.js and card-edit.html + card-edit.js in jsdom):
// the page around a frame can post to it with the same e.source as the banner, so a frame takes only the
// banner's own 'init' (the key in its URL fragment), and only once. A page flooding it with 'init' messages
// can't push the real one out.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { initGate, newFrameKey } from '../src/shared/frame-key.js';

const KEY = '0123456789abcdef0123456789abcdef';
let sent = [];
let replies = {};
let instance = 0;

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

before(() => {
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext',
      sendMessage: async (msg) => { sent.push(msg); return replies[msg.type]?.(msg) ?? { ok: false, error: { code: 'internal', message: 'x' } }; },
    },
  };
});

async function openFrame(page, { hash = `#${KEY}`, reply } = {}) {
  sent = [];
  replies = reply;
  const html = readFileSync(new URL(`../src/save/${page}.html`, import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: `https://extension.test/src/save/${page}.html${hash}`, pretendToBeVisual: true });
  const told = [];
  dom.window.postMessage = (data) => told.push(data); // window.parent of a top-level jsdom window is itself
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  await import(`../src/save/${page}.js?instance=${++instance}`);
  const post = (data) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data, source: dom.window }));
  return { dom, told, post, $: (id) => dom.window.document.getElementById(id) };
}

const NOT_FOUND = { ok: false, error: { code: 'not_found', message: 'Nothing to save' } };

test('initGate: only a message with the frame key, only once; a frame without a key takes none', () => {
  const gate = initGate(`#${KEY}`);
  assert.equal(gate({ passybleSave: 'init', token: 'x' }), false, 'no key');
  assert.equal(gate({ passybleSave: 'init', token: 'x', key: 'ffffffffffffffffffffffffffffffff' }), false, 'another key');
  assert.equal(gate(null), false);
  assert.equal(gate({ passybleSave: 'init', token: 't', key: KEY }), true);
  assert.equal(gate({ passybleSave: 'init', token: 't', key: KEY }), false, 'only once');
  for (const hash of ['', '#', '#short', undefined, `#${KEY.toUpperCase()}`]) {
    const none = initGate(hash);
    assert.equal(none({ key: hash ? hash.slice(1) : undefined }), false, String(hash));
  }
  assert.match(newFrameKey(), /^[0-9a-f]{32}$/);
  assert.notEqual(newFrameKey(), newFrameKey());
});

test('login edit frame: a page flooding it with "init" never reaches the background, and the banner\'s init still loads', async () => {
  const { told, post, $ } = await openFrame('edit', {
    reply: { 'save.edit-get': (msg) => (msg.token === 'tok-1' ? { ok: true, result: { username: 'alice', password: 'hunter2', check: null } } : NOT_FOUND) },
  });
  assert.equal(told[0]?.passybleSave, 'ready');
  for (let i = 0; i < 50; i++) post({ passybleSave: 'init', token: `bogus-${i}` });
  post({ passybleSave: 'init', token: 'guess', key: 'ffffffffffffffffffffffffffffffff' });
  await flush();
  assert.deepEqual(sent, [], 'nothing without the frame key goes to the background');
  post({ passybleSave: 'init', token: 'tok-1', key: KEY });
  await flush();
  assert.deepEqual(sent, [{ type: 'save.edit-get', token: 'tok-1' }]);
  assert.equal($('username').value, 'alice');
  assert.equal($('password').value, 'hunter2');
  assert.ok(told.some((m) => m.passybleSave === 'loaded'));
  // A replay of the banner's init (the key is spent) does nothing more.
  post({ passybleSave: 'init', token: 'tok-1', key: KEY });
  await flush();
  assert.equal(sent.length, 1);
});

test('login edit frame: only the first keyed init counts, even when its token is refused', async () => {
  const { told, post } = await openFrame('edit', {
    reply: { 'save.edit-get': (msg) => (msg.token === 'tok-1' ? { ok: true, result: { username: 'alice' } } : NOT_FOUND) },
  });
  post({ passybleSave: 'init', token: 'stale', key: KEY });
  post({ passybleSave: 'init', token: 'tok-1', key: KEY });
  await flush();
  assert.deepEqual(sent.map((m) => m.token), ['stale']);
  assert.ok(!told.some((m) => m.passybleSave === 'loaded'), 'the banner times out and drops Edit');
});

test('a frame opened without a key (not by the banner) takes no init at all', async () => {
  const { post } = await openFrame('edit', { hash: '', reply: { 'save.edit-get': () => ({ ok: true, result: { username: 'alice' } }) } });
  post({ passybleSave: 'init', token: 'tok-1' });
  post({ passybleSave: 'init', token: 'tok-1', key: '' });
  await flush();
  assert.deepEqual(sent, []);
});

test('card edit frame: the same rule, the banner\'s keyed init only, once', async () => {
  const { told, post, $ } = await openFrame('card-edit', {
    reply: { 'card.edit-get': (msg) => (msg.token === 'card-tok'
      ? { ok: true, result: { holder: 'Alice Doe', brand: 'visa', last4: '4242', expiry_month: 4, expiry_year: 2029, mode: 'save' } } : NOT_FOUND) },
  });
  for (let i = 0; i < 20; i++) post({ passybleSave: 'init', token: `bogus-${i}` });
  post({ passybleSave: 'init', token: 'card-tok', key: KEY });
  post({ passybleSave: 'init', token: 'card-tok', key: KEY });
  await flush();
  assert.deepEqual(sent, [{ type: 'card.edit-get', token: 'card-tok' }]);
  assert.equal($('holder').value, 'Alice Doe');
  assert.ok(told.some((m) => m.passybleSave === 'loaded'));
});

test('card edit frame: a Save refused for an expiry it cannot read leaves the fields open to fix it ("enable")', async () => {
  const { told, post, $ } = await openFrame('card-edit', {
    reply: {
      'card.edit-get': () => ({ ok: true, result: { holder: 'Alice Doe', brand: 'visa', last4: '4242', expiry_month: 4, expiry_year: 2029, mode: 'save' } }),
      'card.edit-set': () => ({ ok: true, result: {} }),
    },
  });
  post({ passybleSave: 'init', token: 'card-tok', key: KEY });
  await flush();
  $('expiry').value = '13/99';
  post({ passybleSave: 'flush', seq: 's1' });
  post({ passybleSave: 'disable' });
  await flush();
  const refused = told.find((m) => m.passybleSave === 'flushed');
  assert.equal(refused.seq, 's1');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'invalid_params');
  assert.equal($('expiry').disabled, true);
  // The banner keeps its Edit section open: the fields take edits again.
  post({ passybleSave: 'enable' });
  assert.equal($('expiry').disabled, false);
  assert.equal($('holder').disabled, false);
  $('expiry').value = '04/30';
  post({ passybleSave: 'flush', seq: 's2' });
  await flush();
  assert.equal(told.filter((m) => m.passybleSave === 'flushed').at(-1).ok, true);
  assert.ok(sent.some((m) => m.type === 'card.edit-set' && m.expiry === '04/30'));
});

test('login edit frame: "enable" after "disable" lets the user edit again', async () => {
  const { post, $ } = await openFrame('edit', {
    reply: { 'save.edit-get': () => ({ ok: true, result: { username: 'alice', password: 'hunter2', check: null } }) },
  });
  post({ passybleSave: 'init', token: 'tok-1', key: KEY });
  await flush();
  post({ passybleSave: 'disable' });
  assert.equal($('username').disabled, true);
  assert.equal($('password').disabled, true);
  post({ passybleSave: 'enable' });
  assert.equal($('username').disabled, false);
  assert.equal($('password').disabled, false);
});
