// The HTTP sign-in prompt page (src/http-auth/prompt.html): logins as a keyboard-friendly radio list, the
// plain-http warning, Unlock while locked, and nothing sent to the site without Sign in.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const messages = [];
let reply = () => ({ ok: true, result: null });
let instance = 0;
const flush = () => new Promise((r) => setTimeout(r, 0));

const VIEW = {
  origin: 'https://router.example:8443', host: 'router.example:8443', insecure: false, locked: false,
  items: [{ id: 'a', title: 'Router', username: 'admin' }, { id: 'b', title: 'Router (guest)', username: '' }],
};

async function openPage(view = VIEW) {
  const html = readFileSync(new URL('../src/http-auth/prompt.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'chrome-extension://pass-ext/src/http-auth/prompt.html#tok1', pretendToBeVisual: true });
  const closed = { count: 0 };
  dom.window.close = () => { closed.count++; };
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  messages.length = 0;
  reply = (msg) => (msg.type === 'httpauth.get' ? { ok: true, result: view } : { ok: true, result: {} });
  await import(`../src/http-auth/prompt.js?instance=${++instance}`);
  await flush();
  await flush();
  const $ = (id) => dom.window.document.getElementById(id);
  return { win: dom.window, doc: dom.window.document, $, closed };
}

before(() => {
  globalThis.chrome = {
    runtime: { id: 'pass-ext', sendMessage: async (msg) => { messages.push(msg); return reply(msg); } },
  };
});

test('lists the logins as radios, the first picked and focused; the host shows; no warning on https', async () => {
  const { doc, $ } = await openPage();
  assert.deepEqual(messages.map((m) => [m.type, m.token]), [['httpauth.get', 'tok1']]);
  assert.equal($('host').textContent, 'router.example:8443');
  assert.equal($('insecure').hidden, true);
  const radios = [...doc.querySelectorAll('input[name="login"]')];
  assert.deepEqual(radios.map((r) => r.value), ['a', 'b']);
  assert.equal(radios[0].checked, true);
  assert.equal(doc.activeElement, radios[0]);
  assert.equal($('sign-in').hidden, false);
  assert.equal($('unlock').hidden, true);
  assert.equal($('title').textContent, 'Sign in to this site');
  const rows = [...doc.querySelectorAll('.login')].map((l) => l.textContent);
  assert.match(rows[1], /\(no username\)/);
});

test('Sign in sends the picked login only, then closes; an error stays in the window', async () => {
  const { win, doc, $, closed } = await openPage();
  doc.querySelectorAll('input[name="login"]')[1].checked = true;
  reply = (msg) => (msg.type === 'httpauth.sign-in' ? { ok: false, error: { code: 'cancelled', message: 'Cancelled' } } : { ok: true, result: {} });
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  await flush();
  await flush();
  const sent = messages.filter((m) => m.type === 'httpauth.sign-in');
  assert.deepEqual(sent, [{ type: 'httpauth.sign-in', token: 'tok1', id: 'b' }]);
  assert.notEqual($('msg').textContent, '');
  assert.equal(closed.count, 0);
  assert.equal($('sign-in').disabled, false);
  reply = () => ({ ok: true, result: { done: true } });
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  await flush();
  await flush();
  assert.equal(closed.count, 1);
});

test('"Use browser dialog" and Escape hand the request to the browser and close', async () => {
  const one = await openPage();
  one.$('use-browser').click();
  await flush();
  assert.deepEqual(messages.filter((m) => m.type === 'httpauth.browser').length, 1);
  assert.equal(one.closed.count, 1);
  assert.equal(messages.some((m) => m.type === 'httpauth.sign-in'), false);

  const two = await openPage();
  two.doc.dispatchEvent(new two.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(messages.filter((m) => m.type === 'httpauth.browser').length, 1);
  assert.equal(two.closed.count, 1);
});

test('plain http shows the warning', async () => {
  const { $ } = await openPage({ ...VIEW, insecure: true, origin: 'http://nas.example', host: 'nas.example' });
  assert.equal($('insecure').hidden, false);
  assert.match($('insecure').textContent, /without encryption/);
});

test('locked: Unlock first, then the list', async () => {
  const { doc, $ } = await openPage({ ...VIEW, locked: true, items: [] });
  assert.equal($('unlock').hidden, false);
  assert.equal($('locked').hidden, false);
  assert.equal($('sign-in').hidden, true);
  assert.equal(doc.activeElement, $('unlock'));
  reply = (msg) => (msg.type === 'httpauth.unlock' ? { ok: true, result: { ...VIEW } } : { ok: true, result: {} });
  $('unlock').click();
  await flush();
  await flush();
  assert.equal($('unlock').hidden, true);
  assert.equal(doc.querySelectorAll('input[name="login"]').length, 2);
});

test('a request that ended already: the window closes', async () => {
  reply = () => ({ ok: false, error: { code: 'not_found', message: 'ended' } });
  const dom = new JSDOM(readFileSync(new URL('../src/http-auth/prompt.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, ''),
    { url: 'chrome-extension://pass-ext/src/http-auth/prompt.html#gone' });
  let closed = 0;
  dom.window.close = () => { closed++; };
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  await import(`../src/http-auth/prompt.js?instance=${++instance}`);
  await flush();
  await flush();
  assert.equal(closed, 1);
});

test('an unlock that never comes back leaves "Use browser dialog" and Escape as the way out', async () => {
  const { $, closed } = await openPage({ ...VIEW, locked: true, items: [] });
  reply = (msg) => (msg.type === 'httpauth.unlock' ? new Promise(() => {}) : { ok: true, result: {} });
  $('unlock').click();
  await flush();
  assert.equal($('unlock').disabled, true);
  assert.equal($('use-browser').disabled, false);
  $('use-browser').click();
  await flush();
  assert.equal(messages.filter((m) => m.type === 'httpauth.browser').length, 1);
  assert.equal(closed.count, 1);
});
