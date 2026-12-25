// A fill nobody focused a field for: which embedded frame gets it is decided by the address the browser reports for
// the frame and the agent's rules, never by what a page says.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const evt = () => { const fns = []; return { addListener: (f) => fns.push(f), removeListener: () => {}, fns }; };
const TOP = 'https://www.example.com/';
const SITES = { 'https://sso.example.com': ['gh'], 'https://evil.example.net': ['other'], 'https://big.example.net': [] };
let onMessage;
let frames; // frameId -> { url, origin?, area?, claims? }
let filled;
let topHasForm;
let asked;
let crossTo = [];
let frameAsks = true;

function port() {
  const p = { onMessage: evt(), onDisconnect: evt(), disconnect: () => {} };
  p.postMessage = (msg) => queueMicrotask(() => {
    if (msg.method === 'logins.find') asked.push(msg.params.url);
    const result = msg.method === 'status' ? { locked: false, version: '1', features: [] }
      : msg.method === 'logins.find' ? { items: (SITES[new URL(msg.params.url).origin] || []).map((id) => ({ id })) } : {};
    p.onMessage.fns.forEach((f) => f({ id: msg.id, result }));
  });
  return p;
}
const send = (msg, sender) => new Promise((resolve) => { if (!onMessage(msg, { id: 'pass-ext', ...sender }, resolve)) resolve(undefined); });
const popupFill = (id = 'gh') => send({ type: 'popup.fill', tabId: 1, id }, { url: 'chrome-extension://pass-ext/src/popup/popup.html' });

async function toTab(tabId, msg, opts) {
  if (msg.type === 'cmd.login-frame') {
    if (opts?.frameId === 0) return { ok: topHasForm };
    for (const [frameId, f] of Object.entries(frames)) {
      await send({ type: 'frame.login', token: f.token ?? msg.token, area: f.area ?? 100, url: f.claims }, { url: f.url, origin: f.origin ?? new URL(f.url).origin, frameId: Number(frameId), tab: { id: f.tab ?? tabId, url: TOP } });
    }
    return { ok: true };
  }
  if (msg.type === 'cmd.fill-cross') {
    crossTo.push(opts.frameId);
    // The frame asks for the login; the person says no in the app.
    if (frameAsks) await send({ type: 'logins.fill_cross', id: msg.id }, { url: 'https://sso.example.com/login', frameId: opts.frameId, tab: { id: tabId, url: TOP } });
    return { ok: false };
  }
  if (msg.type === 'cmd.fill-item') { filled.push(opts.frameId); return { ok: opts.frameId !== 0 || topHasForm }; }
  return { ok: true };
}

before(async () => {
  const area = () => ({ get: async () => ({}), set: async () => {}, remove: async () => {} });
  globalThis.chrome = {
    runtime: { id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`, connectNative: port, onMessage: { addListener: (f) => { onMessage = f; } },
      onConnect: evt(), onInstalled: evt(), onStartup: evt(), sendMessage: async () => undefined },
    alarms: { create: async () => {}, onAlarm: evt() },
    tabs: { onRemoved: evt(), onActivated: evt(), onUpdated: evt(), query: async () => [], get: async () => ({ id: 1, url: TOP }), sendMessage: toTab },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: evt() }, commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
    scripting: { executeScript: async () => [] },
    storage: { local: area(), sync: area(), onChanged: evt() },
  };
  await import('../src/background.js');
});
beforeEach(() => { filled = []; asked = []; topHasForm = false; frames = {}; });

test('the frame of the login\'s site gets it, whatever the others claim or how big they are', async () => {
  frames = { 3: { url: 'https://evil.example.net/login', area: 9000, claims: 'https://sso.example.com/' }, 4: { url: 'https://big.example.net/', area: 5000 }, 5: { url: 'https://sso.example.com/login' } };
  assert.equal((await popupFill()).result.ok, true);
  assert.deepEqual(filled, [5]);
  assert.ok(asked.includes('https://evil.example.net/login'), 'asked with the address the browser gave');
});

test('no matching frame: the top frame answers, as before', async () => {
  frames = { 3: { url: 'https://evil.example.net/login' } };
  assert.equal((await popupFill()).result.ok, false);
  assert.deepEqual(filled, [0]);
});

test('a sign-in form in the top frame wins; no frame is asked', async () => {
  topHasForm = true;
  frames = { 5: { url: 'https://sso.example.com/login' } };
  await popupFill();
  assert.deepEqual(filled, [0]);
  assert.deepEqual(asked, []);
});

test('a sandboxed frame, a wrong token, another tab: not taken', async () => {
  for (const odd of [{ origin: 'null' }, { token: 'guess' }, { tab: 2 }]) {
    filled = [];
    frames = { 5: { url: 'https://sso.example.com/login', ...odd } };
    await popupFill();
    assert.deepEqual(filled, [0], JSON.stringify(odd));
  }
});

test("another site's login refused in the focused frame: the top frame isn't asked as well", async () => {
  const page = { url: 'https://sso.example.com/login', frameId: 5, tab: { id: 1, url: TOP } };
  await send({ type: 'focus' }, page);
  const cross = () => send({ type: 'popup.fill-cross', tabId: 1, id: 'other' }, { url: 'chrome-extension://pass-ext/src/popup/popup.html' });
  assert.equal((await cross()).result.ok, false);
  assert.deepEqual(crossTo, [5]);
  // A frame without a form never asked: the top frame may have one.
  crossTo = [];
  frameAsks = false;
  await cross();
  assert.deepEqual(crossTo, [5, 0]);
});
