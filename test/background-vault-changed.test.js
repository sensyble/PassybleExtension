// An edit made in the desktop app (the agent's `vault_changed` event) or in the popup reaches the pages and an
// open popup at once, and the toolbar badge is read again; what follows within 150 ms is one more message. After a
// lost connection (the app restarted) they are told too: what the app said meanwhile was missed. Nothing polls.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const evt = () => {
  const fns = [];
  return { addListener: (f) => fns.push(f), removeListener: () => {}, fns };
};

const calls = []; // [method, params] sent to the agent
let agent = () => ({ items: [], pending_otp: null });
const tabsById = new Map([
  [1, { id: 1, url: 'https://github.com/login', active: true }],
  [2, { id: 2, url: 'https://www.example.com/', active: false }],
]);
const tabMessages = [];
const pageMessages = []; // runtime.sendMessage: the popup and other extension pages
let onMessage;
let port = null;

function fakePort() {
  const p = { onMessage: evt(), onDisconnect: evt() };
  p.postMessage = (msg) => {
    calls.push([msg.method, msg.params]);
    queueMicrotask(async () => {
      const out = await agent(msg.method, msg.params);
      p.onMessage.fns.forEach((f) => f(out?.error ? { id: msg.id, error: out.error } : { id: msg.id, result: out }));
    });
  };
  p.disconnect = () => {};
  port = p;
  return p;
}

before(async () => {
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext', lastError: undefined,
      getURL: (p) => `chrome-extension://pass-ext/${p}`,
      connectNative: () => fakePort(),
      onMessage: { addListener: (f) => { onMessage = f; } },
      onInstalled: evt(), onStartup: evt(),
      sendMessage: async (msg) => { pageMessages.push(msg); },
    },
    alarms: { create: async () => {}, onAlarm: evt() },
    tabs: {
      onRemoved: evt(), onActivated: evt(), onUpdated: evt(),
      query: async (q) => [...tabsById.values()].filter((t) => !q?.active || t.active),
      get: async (id) => tabsById.get(id),
      sendMessage: async (tabId, msg, opts) => { tabMessages.push([tabId, msg, opts]); return { ok: true }; },
    },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: evt() },
    commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
    scripting: { executeScript: async () => [] },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}), set: async () => {} },
      onChanged: evt(),
    },
  };
  await import('../src/background.js');
});

function send(msg, sender) {
  return new Promise((resolve) => {
    const async = onMessage(msg, { id: 'pass-ext', ...sender }, resolve);
    if (!async) resolve(undefined);
  });
}

const POPUP = { url: 'chrome-extension://pass-ext/src/popup/popup.html' };
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const told = () => tabMessages.filter(([, m]) => m.type === 'vault_changed');
const toldPages = () => pageMessages.filter((m) => m.type === 'vault_changed');
const event = (name, data = {}) => port.onMessage.fns.forEach((f) => f({ event: name, data }));

test("the desktop app's vault_changed event reaches the active tab and the popup at once, the rest of a burst as one more, and the badge is read again", async () => {
  await send({ type: 'popup.status' }, POPUP); // opens the native port
  await settle(20);
  assert.ok(port, 'connected');
  tabMessages.length = 0;
  pageMessages.length = 0;
  calls.length = 0;

  const at = performance.now();
  event('vault_changed');
  assert.equal(toldPages().length, 1, 'the popup in the same moment');
  await settle(0);
  assert.deepEqual(told().map(([id]) => id), [1], 'and the active tab only');
  assert.ok(performance.now() - at < 100, `told after ${performance.now() - at} ms`);
  event('vault_changed');
  event('vault_changed');
  await settle(20);
  assert.equal(told().length, 1, 'the rest is gathered');
  await settle();
  assert.deepEqual(told().map(([id]) => id), [1, 1], 'and told once at its end');
  assert.equal(toldPages().length, 2);
  assert.ok(calls.some(([m, p]) => m === 'logins.find' && p.url === 'https://github.com/login'), 'the badge asks again');

  // The next change is told again.
  event('vault_changed');
  await settle();
  assert.equal(told().length, 3);
  await settle();
  assert.equal(told().length, 3, 'nothing more without a change');
});

test('the app restarts: once it answers again, the pages hear its lock state and that things may have changed', async () => {
  const heard = () => pageMessages.map((m) => (m.type === 'lock_state' ? `locked ${m.locked}` : m.type));
  agent = (m) => (m === 'status' ? { locked: true, features: [] } : { items: [], locked: true, pending_otp: null });
  pageMessages.length = 0;
  const old = port;
  old.onDisconnect.fns.forEach((f) => f({ error: { message: 'Native host has exited.' } }));
  await settle(20);
  assert.equal(port, old, 'no connection by itself: that would start an app the person closed');
  assert.deepEqual(heard(), []);

  // The host is back before the app: its own "not running" is no answer of the app.
  const up = agent;
  agent = () => ({ error: { code: 'agent_unavailable', message: 'The Passyble desktop app is not running' } });
  await send({ type: 'popup.status' }, POPUP);
  await settle(20);
  assert.notEqual(port, old, 'the next request connects again');
  assert.deepEqual(heard(), []);

  agent = up;
  await send({ type: 'popup.status' }, POPUP);
  await settle();
  assert.deepEqual(heard(), ['locked true', 'vault_changed']);
  await send({ type: 'popup.status' }, POPUP);
  await settle();
  assert.equal(pageMessages.length, 2, 'once');
});

test("the popup's own edit is told to the pages too, so an open menu there shows it (even with an older desktop app)", async () => {
  agent = (m) => (m === 'logins.delete' ? { deleted: true } : { items: [], pending_otp: null });
  tabMessages.length = 0;
  pageMessages.length = 0;
  const res = await send({ type: 'popup.edit-delete', tabId: 1, id: 'gh' }, POPUP);
  assert.equal(res.ok, true, JSON.stringify(res));
  await settle();
  assert.equal(told().length, 1);
  assert.equal(toldPages().length, 1);
});
