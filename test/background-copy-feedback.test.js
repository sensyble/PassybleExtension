// Feedback for copies the popup asked for: Windows Hello and the desktop app's prompt take the focus and close the
// popup, so the outcome of a copy that finishes after that goes to the page (`cmd.notice`) or to the next popup.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const evt = () => {
  const fns = [];
  return { addListener: (f) => fns.push(f), removeListener: () => {}, fns };
};

const calls = []; // [method, params] sent to the agent
let agent = () => ({});
const tabsById = new Map([[1, { id: 1, url: 'https://github.com/login', active: true, windowId: 5 }]]);
const tabMessages = [];
let tabReply = async () => ({ ok: true });
let onMessage;
const onConnect = evt();
const menuClicked = evt();
let popupsOpened = 0;

function fakePort() {
  const port = { onMessage: evt(), onDisconnect: evt() };
  port.postMessage = (msg) => {
    calls.push([msg.method, msg.params]);
    queueMicrotask(async () => {
      const out = await agent(msg.method, msg.params);
      const reply = out && out.__error ? { id: msg.id, error: out.__error } : { id: msg.id, result: out };
      port.onMessage.fns.forEach((f) => f(reply));
    });
  };
  port.disconnect = () => {};
  return port;
}

before(async () => {
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext', lastError: undefined,
      getURL: (p) => `chrome-extension://pass-ext/${p}`,
      connectNative: () => fakePort(),
      onMessage: { addListener: (f) => { onMessage = f; } },
      onConnect,
      onInstalled: evt(), onStartup: evt(),
      sendMessage: async () => undefined,
    },
    alarms: { create: async () => {}, onAlarm: evt() },
    tabs: {
      onRemoved: evt(), onActivated: evt(), onUpdated: evt(),
      query: async () => [...tabsById.values()],
      get: async (id) => tabsById.get(id),
      sendMessage: async (tabId, msg, opts) => { tabMessages.push([tabId, msg, opts]); return tabReply(tabId, msg, opts); },
    },
    windows: { get: async () => ({ left: 0, top: 0, width: 1200, height: 800 }), create: async () => ({ id: 9 }) },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: menuClicked },
    commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {}, openPopup: async () => { popupsOpened++; } },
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

const POPUP_URL = 'chrome-extension://pass-ext/src/popup/popup.html';
const popupSender = { url: POPUP_URL, documentId: 'doc-1' };
const tick = () => new Promise((r) => setTimeout(r, 0));
const notices = () => tabMessages.filter(([, msg]) => msg.type === 'cmd.notice').map(([tabId, msg, opts]) => ({ tabId, text: msg.text, frameId: opts?.frameId }));

/** A popup's port (POPUP_PORT): `close()` is the popup closing. */
function openPopupPort(documentId = 'doc-1') {
  const port = { name: 'passyble-popup', sender: { id: 'pass-ext', url: POPUP_URL, documentId }, onDisconnect: evt(), posted: [] };
  port.postMessage = (m) => port.posted.push(m);
  port.close = () => port.onDisconnect.fns.forEach((f) => f());
  onConnect.fns.forEach((f) => f(port));
  return port;
}

/** An unlocked desktop app whose `logins.copy` / `cards.fill` answer as `copy` says. */
function copyingAgent({ copy = () => ({ copied: true }), locked = false } = {}) {
  const state = { locked };
  agent = (m, p) => {
    if (m === 'status') return { locked: state.locked, version: '1', features: ['edit', 'logins.search', 'unlock.inline', 'cards'] };
    if (m === 'unlock.hello') { state.locked = false; return { locked: false }; }
    if (m === 'logins.find') return { items: [], pending_otp: null, locked: state.locked };
    if (state.locked) return { __error: { code: 'locked', message: 'Vault is locked' } };
    if (m === 'logins.copy' || m === 'cards.fill') return copy(m, p);
    return {};
  };
  return state;
}

function reset() {
  tabMessages.length = 0;
  calls.length = 0;
  tabReply = async () => ({ ok: true });
}

test('a copy that finishes after the popup closed: the page says so', async () => {
  reset();
  copyingAgent();
  const res = await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true }, popupSender);
  assert.equal(res.ok, true);
  await tick();
  assert.deepEqual(notices(), [{ tabId: 1, text: 'Password copied by Passyble, clears in 45 s', frameId: 0 }]);
});

test('the popup that asked is still open: it says it itself, no notice on the page', async () => {
  reset();
  copyingAgent();
  const port = openPopupPort('doc-1');
  try {
    await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'totp', own: true }, popupSender);
    await tick();
    assert.deepEqual(notices(), []);
    // Another popup (a new one) is open, not the one that asked: the page says it.
    await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'totp', own: true }, { ...popupSender, documentId: 'doc-old' });
    await tick();
    assert.deepEqual(notices().map((n) => n.text), ['2FA code copied by Passyble, clears in 45 s']);
  } finally {
    port.close();
  }
});

test('cancelled in Windows Hello or the desktop app: "not copied"; other errors their own message', async () => {
  reset();
  copyingAgent({ copy: () => ({ __error: { code: 'cancelled', message: 'Cancelled' } }) });
  const res = await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true }, popupSender);
  assert.equal(res.error.code, 'cancelled');
  await tick();
  assert.deepEqual(notices().map((n) => n.text), ['Password not copied']);
  reset();
  copyingAgent({ copy: () => ({ __error: { code: 'not_found', message: 'Not found' } }) });
  await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true }, popupSender);
  await tick();
  assert.equal(notices().length, 1);
  assert.ok(!/copied by Passyble/.test(notices()[0].text));
});

test('a card value the desktop app copied: the page says so, with when it clears', async () => {
  reset();
  tabsById.set(2, { id: 2, url: 'https://shop.example.com/checkout', active: false, windowId: 5 });
  copyingAgent({ copy: (m, p) => ({ copied: true, field: p.field }) });
  const res = await send({ type: 'popup.card-copy', tabId: 2, id: 'card1', field: 'number' }, popupSender);
  assert.deepEqual(res.result, { copied: true });
  await tick();
  assert.deepEqual(notices().map((n) => n.text), ['Card number copied, clears in 45 s']);
});

test('no content script on the tab: the next popup that opens shows it, once', async () => {
  reset();
  copyingAgent();
  tabReply = async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); };
  await send({ type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true }, popupSender);
  await tick();
  await tick();
  const port = openPopupPort('doc-2');
  assert.deepEqual(port.posted, [{ type: 'feedback', text: 'Password copied by Passyble, clears in 45 s' }]);
  port.close();
  const again = openPopupPort('doc-3');
  assert.deepEqual(again.posted, [], 'shown once');
  again.close();
});

test('popup.unlock-hello with a pending copy (then.copy): copied here once Windows Hello answers, and the page told', async () => {
  reset();
  copyingAgent({ locked: true });
  const then = { copy: { type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true } };
  const res = await send({ type: 'popup.unlock-hello', then, for: 'gh' }, popupSender);
  assert.equal(res.ok, true);
  assert.deepEqual(res.result.copy, { result: { copied: true } });
  const methods = calls.map((c) => c[0]);
  assert.ok(methods.indexOf('unlock.hello') < methods.indexOf('logins.copy'), 'unlocked, then copied');
  assert.deepEqual(calls.find((c) => c[0] === 'logins.copy')[1], { id: 'gh', field: 'password', url: 'https://github.com/login' });
  await tick();
  assert.deepEqual(notices().map((n) => n.text), ['Password copied by Passyble, clears in 45 s']);
});

test('then.copy only finishes the popup\'s copies, and an error comes back in the answer', async () => {
  reset();
  copyingAgent({ locked: true, copy: () => ({ __error: { code: 'not_found', message: 'Not found' } }) });
  const odd = await send({ type: 'popup.unlock-hello', then: { copy: { type: 'popup.edit-delete', tabId: 1, id: 'gh' } } }, popupSender);
  assert.equal(odd.result.copy, undefined, 'not a copy: nothing done');
  assert.ok(!calls.some((c) => c[0] === 'logins.delete'));
  reset();
  copyingAgent({ locked: true, copy: () => ({ __error: { code: 'not_found', message: 'Not found' } }) });
  const res = await send({ type: 'popup.unlock-hello', then: { copy: { type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'password', own: true } } }, popupSender);
  assert.equal(res.ok, true, 'the unlock itself worked');
  assert.equal(res.result.copy.error.code, 'not_found');
});

test('Windows Hello cancelled for a pending copy: "not copied" on the page', async () => {
  reset();
  copyingAgent({ locked: true });
  const real = agent;
  agent = (m, p) => (m === 'unlock.hello' ? { __error: { code: 'cancelled', message: 'Cancelled' } } : real(m, p));
  const then = { copy: { type: 'popup.copy-item', tabId: 1, id: 'gh', field: 'totp', own: true } };
  const res = await send({ type: 'popup.unlock-hello', then }, popupSender);
  assert.equal(res.error.code, 'cancelled');
  await tick();
  assert.deepEqual(notices().map((n) => n.text), ['2FA code not copied']);
  assert.ok(!calls.some((c) => c[0] === 'logins.copy'));
});

/** The page takes notices but fills nothing: `answer` is what it says to a fill. */
const pageThatAnswers = (answer) => async (tabId, msg) => (msg.type === 'cmd.notice' ? { ok: true } : answer);

test('a fill after an unlock that closed the popup: the page says when nothing was filled, and why', async () => {
  for (const [answer, text] of [
    [{ ok: false }, 'No login form found on this page'],
    [{ ok: false, error: { code: 'url_mismatch', message: 'x' } }, 'That login is saved for a different site'],
  ]) {
    reset();
    copyingAgent({ locked: true });
    tabReply = pageThatAnswers(answer);
    const res = await send({ type: 'popup.unlock-hello', then: { fill: { tabId: 1, id: 'gh' } } }, popupSender);
    assert.equal(res.result.filled, false);
    await tick();
    assert.deepEqual(notices().map((n) => n.text), [text]);
  }
  reset();
  copyingAgent({ locked: true });
  tabReply = pageThatAnswers({ ok: false, error: { code: 'cancelled', message: 'x' } });
  await send({ type: 'popup.unlock-hello', then: { fill: { tabId: 1, id: 'gh' } } }, popupSender);
  await tick();
  assert.deepEqual(notices(), [], 'a "no" of the user needs no message');
});

test('the page menu on a page Passyble cannot run on: the popup opens and says so', async () => {
  reset();
  copyingAgent();
  popupsOpened = 0;
  tabReply = async () => { throw new Error('Could not establish connection'); };
  menuClicked.fns.forEach((f) => f({ menuItemId: 'pass-fill', frameId: 0 }, { id: 1, windowId: 5, url: 'https://github.com/login' }));
  for (let i = 0; i < 80 && !popupsOpened; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(popupsOpened, 1);
  const port = openPopupPort('doc-2');
  assert.deepEqual(port.posted.map((m) => m.text), ["Passyble can't run on this page"]);
  port.close();
});

/** An unlocked (or locked) app that has a note, a bank account and an identity. */
function itemsAgent({ locked = false, copy = () => ({ copied: true }) } = {}) {
  const state = { locked };
  agent = (m, p) => {
    if (m === 'status') return { locked: state.locked, version: '1', features: ['edit', 'logins.search', 'unlock.inline', 'cards', 'identities', 'items', 'notes'] };
    if (m === 'unlock.hello') { state.locked = false; return { locked: false }; }
    if (state.locked) return { __error: { code: 'locked', message: 'Vault is locked' } };
    if (m === 'identities.fill') return { full_name: 'Ada Lovelace', email: 'ada@example.org' };
    if (m === 'items.reveal' || m === 'notes.get' || m === 'cards.fill') return copy(m, p);
    return {};
  };
}

/** Chrome's offscreen document, which writes the clipboard for the service worker. */
function withOffscreen(written, result = 'written') {
  const { sendMessage } = globalThis.chrome.runtime;
  globalThis.chrome.offscreen = { createDocument: async () => {}, closeDocument: async () => {} };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg.type !== 'clipboard.write') return undefined;
    written.push(msg.text);
    return { result };
  };
  return () => { delete globalThis.chrome.offscreen; globalThis.chrome.runtime.sendMessage = sendMessage; };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('a field of an item and a note: copied or not, the page says so once the popup is gone', async () => {
  const field = { type: 'popup.item-reveal', tabId: 1, id: 'bank', field: 'bank.iban', label: 'IBAN', copy: true };
  const note = { type: 'popup.note-get', tabId: 1, id: 'n1', copy: true };
  for (const [msg, done] of [[field, 'IBAN copied, clears in 45 s'], [note, 'Note copied, clears in 45 s']]) {
    reset();
    itemsAgent();
    assert.deepEqual((await send(msg, popupSender)).result, { copied: true });
    await settle();
    assert.deepEqual(notices().map((n) => n.text), [done]);
    reset();
    itemsAgent({ copy: () => ({ __error: { code: 'cancelled', message: 'Cancelled' } }) });
    await send(msg, popupSender);
    await settle();
    assert.deepEqual(notices().map((n) => n.text), ["Couldn't copy"]);
  }
  reset();
  itemsAgent({ copy: () => ({ value: 'DE00' }) });
  await send({ ...field, copy: undefined }, popupSender);
  await settle();
  assert.deepEqual(notices(), [], 'shown, not copied: nothing to say');
});

test('an unlock that closed the popup finishes the copy of a field, a note and an identity; a field is never shown that way', async () => {
  const written = [];
  const restore = withOffscreen(written);
  try {
    const copies = [
      { type: 'popup.item-reveal', tabId: 1, id: 'bank', field: 'bank.iban', label: 'IBAN', copy: true },
      { type: 'popup.note-get', tabId: 1, id: 'n1', copy: true },
      { type: 'popup.identity-copy', tabId: 1, id: 'home', field: 'email' },
    ];
    for (const copy of copies) {
      reset();
      itemsAgent({ locked: true });
      const res = await send({ type: 'popup.unlock-hello', then: { copy } }, popupSender);
      assert.ok(res.result.copy?.result, copy.type);
      await settle();
      assert.equal(notices().length, 1, copy.type);
    }
    assert.deepEqual(written, ['ada@example.org']);
    reset();
    itemsAgent({ locked: true });
    const shown = await send({ type: 'popup.unlock-hello', then: { copy: { ...copies[0], copy: undefined } } }, popupSender);
    assert.equal(shown.result.copy, undefined);
    assert.ok(!calls.some((c) => c[0] === 'items.reveal'));
  } finally {
    restore();
  }
});

test('a value the popup would copy itself: copied here when it is gone, left to it while it is open', async () => {
  tabsById.set(2, { id: 2, url: 'https://shop.example.com/checkout', active: false, windowId: 5 });
  const card = { type: 'popup.card-copy', tabId: 2, id: 'card1', field: 'number' };
  const written = [];
  let restore = withOffscreen(written);
  try {
    reset();
    itemsAgent({ copy: () => ({ number: '4242424242424242' }) });
    await send(card, popupSender);
    await settle();
    assert.deepEqual(written, ['4242424242424242']);
    assert.deepEqual(notices().map((n) => n.text), ['Card number copied, clears in 45 s']);

    reset();
    const port = openPopupPort('doc-1');
    assert.deepEqual((await send(card, popupSender)).result, { value: '4242424242424242' });
    await settle();
    port.close();
    assert.equal(written.length, 1);
    assert.deepEqual(notices(), []);

    restore();
    restore = withOffscreen(written, 'failed');
    reset();
    await send(card, popupSender);
    await settle();
    assert.deepEqual(notices().map((n) => n.text), ["Couldn't copy"]);
  } finally {
    restore();
  }
});
