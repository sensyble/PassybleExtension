// An edit made in the desktop app (the agent's `vault_changed` event) or in the popup reaches the pages and an
// open popup at once: one `vault_changed` message per burst, and the toolbar badge is read again. Nothing polls.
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
      p.onMessage.fns.forEach((f) => f({ id: msg.id, result: out }));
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

test("the desktop app's vault_changed event reaches the active tab and the popup once per burst, and the badge is read again", async () => {
  await send({ type: 'popup.status' }, POPUP); // opens the native port
  await settle(20);
  assert.ok(port, 'connected');
  tabMessages.length = 0;
  pageMessages.length = 0;
  calls.length = 0;

  event('vault_changed');
  event('vault_changed');
  event('vault_changed');
  assert.equal(told().length, 0, 'gathered for a moment first');
  await settle();
  assert.deepEqual(told().map(([id]) => id), [1], 'once, to the active tab only');
  assert.equal(toldPages().length, 1, 'once to the popup');
  assert.ok(calls.some(([m, p]) => m === 'logins.find' && p.url === 'https://github.com/login'), 'the badge asks again');

  // The next change is told again.
  event('vault_changed');
  await settle();
  assert.equal(told().length, 2);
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
