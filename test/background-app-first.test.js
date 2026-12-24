// The Passyble app always wins: with the app installed the background goes to app mode, never offers the vault in
// this browser, and offers once to move its items there. The native host is a stand-in. Demo data only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { b64urlDecode } from '../src/shared/b64url.js';

globalThis.__passFakeWasm = true;

const evt = () => {
  const fns = [];
  return { addListener: (f) => fns.push(f), removeListener: (f) => { const i = fns.indexOf(f); if (i >= 0) fns.splice(i, 1); }, fns };
};

const local = {};
const session = {};
// `answer(msg)`: `{ result }` or `{ error }` for one request; null: "host not found" (no Passyble app registered).
const native = { ports: 0, answer: null, requests: [], port: null };
const told = []; // runtime.sendMessage: what the popup and Options hear
let onMessage;
let onInstalled;
let onStartup;

function nativePort() {
  native.ports++;
  const port = { onMessage: evt(), onDisconnect: evt(), disconnect() {} };
  native.port = port;
  port.postMessage = (msg) => queueMicrotask(() => {
    native.requests.push(msg);
    if (!native.answer) {
      port.onDisconnect.fns.forEach((f) => f({ error: { message: 'Specified native messaging host not found.' } }));
      return;
    }
    port.onMessage.fns.forEach((f) => f({ id: msg.id, ...native.answer(msg) }));
  });
  return port;
}

const FEATURES = ['edit', 'notes.create', 'items.import', 'vaults'];
/** The Passyble app, running and unlocked: `status`, `vaults.list`, and `items.import` answered by `onImport`. */
function appAnswers({ features = FEATURES, onImport = null, locked = false } = {}) {
  const state = { locked };
  return (msg) => {
    if (msg.method === 'status') return { result: { locked: state.locked, version: '1.4', features } };
    if (msg.method === 'unlock') { state.locked = false; return { result: { locked: false } }; }
    if (msg.method === 'vaults.list') {
      return { result: { vaults: [
        { id: 'home', name: 'Personal', home: true, can_edit: true, can_reveal: true, items: 40, open: true },
        { id: 'team', name: 'Team', home: false, can_edit: true, can_reveal: true, items: 3, open: true },
        { id: 'view', name: 'Read only', home: false, can_edit: false, can_reveal: true, items: 3, open: true },
      ], teams: null } };
    }
    if (msg.method === 'items.import') {
      if (state.locked) return { error: { code: 'locked', message: 'Vault is locked' } };
      return onImport ? onImport(msg.params) : { result: { total: 0, added: 0, skipped: 0, failed_count: 0, failed: [] } };
    }
    return { result: {} };
  };
}
const notRunning = () => ({ error: { code: 'agent_unavailable', message: 'The Passyble desktop app is not running' } });

before(async () => {
  onInstalled = evt();
  onStartup = evt();
  const onChanged = evt();
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext', lastError: undefined,
      getURL: (p) => `chrome-extension://pass-ext/${p}`,
      connectNative: () => nativePort(),
      onMessage: { addListener: (f) => { onMessage = f; } },
      onConnect: evt(),
      onInstalled, onStartup,
      sendMessage: async (msg) => { told.push(msg); },
    },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
    alarms: { create: async () => {}, clear: async () => true, onAlarm: evt() },
    idle: { onStateChanged: evt() },
    tabs: {
      onRemoved: evt(), onActivated: evt(), onUpdated: evt(),
      query: async () => [{ id: 1, url: 'https://github.com/login', active: true, windowId: 5 }],
      get: async () => ({ id: 1, url: 'https://github.com/login', active: true, windowId: 5 }),
      sendMessage: async () => ({ ok: true }),
      create: async () => ({ id: 9 }),
    },
    windows: { get: async () => ({ left: 0, top: 0, width: 1200, height: 800 }), create: async () => ({ id: 9 }), getAll: async () => [{ id: 5 }], onRemoved: evt(),
      WINDOW_ID_NONE: -1, onFocusChanged: evt() },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, update: () => {}, onClicked: evt() },
    commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {}, openPopup: async () => { throw new Error('not here'); } },
    scripting: { executeScript: async () => [] },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...local };
          if (typeof keys === 'string') return keys in local ? { [keys]: local[keys] } : {};
          if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in local).map((k) => [k, local[k]]));
          return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in local ? local[k] : d]));
        },
        set: async (o) => {
          const changes = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { oldValue: local[k], newValue: v }]));
          Object.assign(local, structuredClone(o));
          onChanged.fns.forEach((f) => f(changes, 'local'));
        },
        remove: async (k) => { for (const key of [k].flat()) delete local[key]; },
      },
      sync: { get: async () => ({}), set: async () => {} },
      session: {
        setAccessLevel: async () => {},
        get: async (k) => (typeof k === 'string' ? (k in session ? { [k]: structuredClone(session[k]) } : {}) : { ...session }),
        set: async (o) => { Object.assign(session, structuredClone(o)); },
        remove: async (k) => { for (const key of [k].flat()) delete session[key]; },
      },
      onChanged,
    },
  };
  await import('../src/background.js');
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

function send(msg) {
  return new Promise((resolve) => {
    const async = onMessage(msg, { id: 'pass-ext', url: 'chrome-extension://pass-ext/src/options/options.html' }, resolve);
    if (!async) resolve(undefined);
  });
}
async function ok(msg) {
  const res = await send(msg);
  assert.ok(res?.ok, `${msg.type}: ${JSON.stringify(res?.error)}`);
  return res.result;
}
async function fails(msg) {
  const res = await send(msg);
  assert.equal(res?.ok, false, `${msg.type} should fail`);
  return res.error;
}

const MASTER = 'master password 1';
const sent = (method) => native.requests.filter((r) => r.method === method);

test('a new install with the Passyble app installed but not running: app mode at once, no choice, browser mode not offered', async () => {
  native.answer = notRunning;
  for (const f of onInstalled.fns) await f({ reason: 'install' });
  await settle(20);
  assert.equal(local.vaultMode, 'app', 'installed counts, running or not');
  assert.equal(local.vaultHostSeen, 'present');
  const state = await ok({ type: 'vault.state' });
  assert.deepEqual([state.mode, state.app_installed, state.app_gone, state.move], ['app', true, false, null]);
  // The vault in this browser isn't offered while the app is installed.
  assert.equal((await fails({ type: 'vault.create', password: MASTER })).code, 'invalid_state');
  assert.equal((await fails({ type: 'vault.set-mode', mode: 'browser' })).code, 'invalid_state');
  assert.equal(local.vaultMode, 'app');
});

test('the app closed or slow never leaves app mode: "not running" is still installed, and counts as no miss', async () => {
  native.answer = notRunning;
  const res = await send({ type: 'popup.status' });
  assert.equal(res.error.code, 'agent_unavailable');
  await settle();
  assert.equal(local.vaultMode, 'app');
  assert.equal(local.vaultHostSeen, 'present');
  assert.equal(local.vaultHostMisses, undefined, 'nothing counted');
  native.answer = appAnswers();
  assert.equal((await ok({ type: 'popup.status' })).version, '1.4');
});

test('the app uninstalled: one "host not found" is not enough; three spaced checks say so, and browser mode is offered again', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    native.answer = null;
    await send({ type: 'popup.status' });
    await settle();
    assert.deepEqual(local.vaultHostMisses?.count, 1);
    assert.equal(local.vaultHostSeen, 'present', 'one failure: still installed');
    // A burst right after counts once.
    await send({ type: 'popup.status' });
    await send({ type: 'popup.status' });
    await settle();
    assert.equal(local.vaultHostMisses.count, 1, 'not spaced: counted once');
    assert.equal((await ok({ type: 'vault.state' })).app_installed, true);
    // A flaky single failure is wiped by the next answer.
    native.answer = appAnswers();
    await ok({ type: 'popup.status' });
    await settle();
    assert.equal(local.vaultHostMisses.count, 0);
    native.answer = null;
    for (let i = 0; i < 3; i++) {
      now += 61_000;
      await send({ type: 'popup.status' });
      await settle();
    }
    assert.equal(local.vaultHostSeen, 'missing');
    assert.equal(local.vaultAppGone, true);
    const state = await ok({ type: 'vault.state' });
    assert.deepEqual([state.mode, state.app_installed, state.app_gone, state.has_vault], ['app', false, true, false],
      'still app mode, nothing created on its own');
  } finally {
    Date.now = realNow;
  }
});

test('the user chooses the vault in this browser again (the app is gone): created, browser mode, the notice answered', async () => {
  const created = await ok({ type: 'vault.create', password: MASTER });
  assert.ok(created.vault_id);
  assert.equal(local.vaultMode, 'browser');
  assert.equal(local.vaultAppGone, false);
  // Demo items: two logins and the fake's card.
  await ok({ type: 'popup.edit-save', tabId: 1, fields: { username: 'octo', password: 'demo-pass-1', urls: ['https://github.com'] } });
  await ok({ type: 'popup.edit-save', tabId: 1, fields: { username: 'ann', password: 'demo-pass-2', urls: ['https://gitlab.com'] } });
  assert.equal((await ok({ type: 'popup.state', tabId: 1 })).browser, true);
});

test('browser mode finds the app (the popup opens): app mode on its own, and the one-time offer counts the items', async () => {
  await later(3_100); // a look every 3 s at most
  native.answer = appAnswers();
  const ports = native.ports;
  await ok({ type: 'popup.state', tabId: 1 });
  await settle(30);
  assert.ok(native.ports > ports, 'looked for the app');
  assert.equal(local.vaultMode, 'app', 'switched by itself');
  assert.equal(local.vaultHostSeen, 'present');
  assert.deepEqual([local.vaultMove.state, local.vaultMove.count], ['offer', 3], '2 logins and a card');
  const popup = await ok({ type: 'popup.state', tabId: 1 });
  assert.deepEqual(popup.move_offer, { count: 3, direct: true });
  const state = await ok({ type: 'vault.state' });
  assert.deepEqual([state.mode, state.has_vault, state.app_installed, state.move.state], ['app', true, true, 'offer']);
  // Looking again later doesn't make a second offer, and a browser in app mode doesn't look at all.
  const before = native.ports;
  await ok({ type: 'vault.state', probe: true });
  assert.equal(native.ports, before);
});

test('"Not now": the popup stops offering, Options keeps it', async () => {
  const state = await ok({ type: 'vault.move-later' });
  assert.equal(state.move.state, 'later');
  assert.equal((await ok({ type: 'popup.state', tabId: 1 })).move_offer, undefined);
  assert.equal(state.has_vault, true, 'nothing lost');
});

test('the vaults the items can go into: editable ones only', async () => {
  const { vaults } = await ok({ type: 'vault.move-targets' });
  assert.deepEqual(vaults.map((v) => v.id), ['home', 'team']);
});

test('an older Passyble app without items.import: "update the app", nothing sent', async () => {
  native.answer = appAnswers({ features: ['edit'] });
  const err = await fails({ type: 'vault.move', password: MASTER });
  assert.deepEqual([err.code, err.reason], ['not_supported', 'needs_update']);
  assert.equal(sent('items.import').length, 0);
});

test('a wrong master password moves nothing', async () => {
  native.answer = appAnswers();
  const err = await fails({ type: 'vault.move', password: 'wrong' });
  assert.equal(err.code, 'wrong_password');
  assert.equal(sent('items.import').length, 0);
  assert.equal(local.vaultMove.state, 'later');
});

test('a partial move: what failed is listed, stays in this browser, and the vault here can\'t be deleted yet', async () => {
  native.answer = appAnswers({ onImport: () => ({ result: { total: 3, added: 1, skipped: 0, failed_count: 2,
    failed: [{ title: 'gitlab.com', kind: 'login', message: 'x' }, { title: 'Visa', kind: 'card', message: 'y' }] } }) });
  const state = await ok({ type: 'vault.move', password: MASTER, vault: 'team' });
  assert.equal(sent('items.import').at(-1).params.vault, 'team', 'into the vault the user chose');
  assert.deepEqual([state.move.state, state.move.added, state.move.failed_count, state.move.failed], ['partial', 1, 2, ['gitlab.com', 'Visa']]);
  assert.equal(state.has_vault, true);
  assert.equal((await fails({ type: 'vault.delete-moved', confirmed: true })).code, 'invalid_state');
});

test('the move: the browser vault opened with its master password, its file and key sent once; duplicates skipped by the app', async () => {
  let seen = null;
  native.answer = appAnswers({ locked: true, onImport: (params) => {
    seen = params;
    return { result: { total: 3, added: 2, skipped: 1, failed_count: 0, failed: [] } };
  } });
  const state = await ok({ type: 'vault.move', password: MASTER });
  assert.equal(sent('unlock').length, 1, 'the app was locked: its own unlock, then once more');
  // The vault file (the fake's JSON) and its 32-byte key.
  const file = JSON.parse(new TextDecoder().decode(b64urlDecode(seen.file)));
  assert.deepEqual(file.logins.map((l) => l.username).sort(), ['ann', 'octo']);
  assert.equal(b64urlDecode(seen.key).length, 32);
  assert.equal(seen.vault, undefined, 'the home vault by default');
  assert.equal(JSON.stringify(local).includes(MASTER), false, 'the master password is never kept');
  assert.deepEqual([state.move.state, state.move.added, state.move.skipped, state.move.failed_count], ['moved', 2, 1, 0]);
  assert.deepEqual([state.mode, state.has_vault], ['app', true], 'the vault here is kept, untouched');
  assert.equal(session.passBrowserVault, undefined, 'and stays locked');
});

test('"Delete the vault in this browser" after the move: confirmed first, then gone; nothing else changes', async () => {
  assert.equal((await fails({ type: 'vault.delete-moved' })).code, 'invalid_params', 'not without the confirmation');
  const state = await ok({ type: 'vault.delete-moved', confirmed: true });
  assert.deepEqual([state.has_vault, state.move, state.mode], [false, null, 'app']);
  assert.equal(local.vaultMove, undefined);
});

test('the browser starting: browser mode looks for the app at once; app mode does not', async () => {
  const before = native.ports;
  for (const f of onStartup.fns) await f();
  await settle();
  assert.equal(native.ports, before, 'app mode: its own requests tell');
});

/** Browser mode with an unlocked vault of two logins and the fake's card; then the app is installed and the browser's window gets the focus. */
async function appAppears({ answers = {}, settings = {} } = {}) {
  await later(3_100); // a look every 3 s at most
  native.answer = null;
  delete local.vaultMove;
  Object.assign(local, { vaultHostSeen: 'missing', vaultAppGone: true, ...settings });
  if ((await ok({ type: 'vault.state' })).has_vault) await ok({ type: 'vault.set-mode', mode: 'browser' });
  else {
    await ok({ type: 'vault.create', password: MASTER });
    await ok({ type: 'popup.edit-save', tabId: 1, fields: { username: 'octo', password: 'demo-pass-1', urls: ['https://github.com'] } });
    await ok({ type: 'popup.edit-save', tabId: 1, fields: { username: 'ann', password: 'demo-pass-2', urls: ['https://gitlab.com'] } });
  }
  await ok({ type: 'popup.unlock-password', password: MASTER });
  assert.equal(local.vaultMode, 'browser');
  await later(3_100);
  native.requests.length = 0;
  told.length = 0;
  native.answer = appAnswers(answers);
  const at = performance.now();
  for (const f of chrome.windows.onFocusChanged.fns) f(5);
  while (local.vaultMode !== 'app' && performance.now() - at < 1000) await tick();
  assert.equal(local.vaultMode, 'app', 'found when the window got the focus');
  const ms = performance.now() - at;
  await settle(30);
  return ms;
}
const offer = async () => (await ok({ type: 'popup.state', tabId: 1 })).move_offer;
const held = () => [session.passBrowserVault !== undefined, session.passBrowserVaultHeld === true];

test('back from installing the app: found at once, the open pages are told, and one click moves everything without the password', async () => {
  let seen = null;
  const ms = await appAppears({ answers: { locked: true, onImport: (params) => {
    seen = params;
    return { result: { total: 3, added: 3, skipped: 0, failed_count: 0, failed: [] } };
  } } });
  assert.ok(ms < 500, `${ms} ms`);
  const heard = told.map((m) => (m.type === 'lock_state' ? `locked ${m.locked}` : m.type));
  assert.ok(heard.includes('vault_mode') && heard.includes('vault_changed'), JSON.stringify(heard));
  assert.equal(heard.filter((x) => x.startsWith('locked')).at(-1), 'locked true', "the app's lock state, not this browser's");
  assert.deepEqual(held(), [true, true]);
  // Every request goes to the app, also while the vault here is unlocked.
  await ok({ type: 'popup.state', tabId: 1 });
  assert.equal(seen, null, 'never on its own');

  const state = await ok({ type: 'vault.move', tabId: 1 });
  assert.equal(sent('unlock').length, 1, "the app's own unlock stays required");
  const file = JSON.parse(new TextDecoder().decode(b64urlDecode(seen.file)));
  assert.deepEqual(file.logins.map((l) => l.username).sort(), ['ann', 'octo']);
  assert.equal(b64urlDecode(seen.key).length, 32);
  assert.deepEqual([state.move.state, state.move.added, state.has_vault], ['moved', 3, true], 'the vault here is kept');
  assert.deepEqual(held(), [false, false], 'and locked again');
  assert.equal((await fails({ type: 'vault.move' })).code, 'verification_required');
});

test('the vault waiting to be moved locks as ever: with the computer, with the app, by "Not now"; then its password is asked', async () => {
  const ends = {
    'the computer locks': () => chrome.idle.onStateChanged.fns.forEach((f) => f('locked')),
    'the app locks': () => native.port.onMessage.fns.forEach((f) => f({ event: 'lock_state', data: { locked: true } })),
    'Lock in the popup': () => ok({ type: 'popup.lock' }),
    'Not now': () => ok({ type: 'vault.move-later' }),
  };
  for (const [name, end] of Object.entries(ends)) {
    await appAppears();
    assert.deepEqual(held(), [true, true], name);
    await end();
    await settle();
    assert.deepEqual(held(), [false, false], name);
    assert.equal((await offer())?.direct, name === 'Not now' ? undefined : false, name);
    assert.equal((await fails({ type: 'vault.move' })).code, 'verification_required', name);
    assert.equal(sent('items.import').length, 0, name);
  }
  assert.equal((await ok({ type: 'vault.move', password: MASTER })).move.state, 'moved', 'the password still works');
});

test('unsaved forms and generated passwords of the vault waiting to be moved: neither offered nor written, and locked with it', async () => {
  await appAppears();
  await ok({ type: 'vault.move-later' });
  native.answer = null;
  await later(3_100);
  Object.assign(local, { vaultHostSeen: 'missing', vaultAppGone: true });
  await ok({ type: 'vault.set-mode', mode: 'browser' });
  await ok({ type: 'popup.unlock-password', password: MASTER });
  const draft = { id: '', vault: '', item_id: '', kind: 'login', title: 'Left open', base: {}, mine: { title: 'Left open' } };
  const { id } = await ok({ type: 'popup.draft-put', form: 'f', tabId: 1, origin: 'https://github.com', draft });
  assert.equal((await ok({ type: 'popup.draft-list', tabId: 1, origin: 'https://github.com' })).drafts.length, 1);

  await appAppears();
  assert.deepEqual(held(), [true, true]);
  for (const msg of [{ type: 'popup.draft-list', tabId: 1 }, { type: 'popup.draft-put', form: 'f', draft: { ...draft, mine: { title: 'Later' } } }, { type: 'popup.draft-open', id },
    { type: 'popup.draft-discard', id }, { type: 'popup.generated-list' }, { type: 'popup.generated-password', id }, { type: 'popup.generated-clear' }]) {
    assert.equal((await fails(msg)).code, 'not_supported', msg.type);
  }
  assert.ok(!JSON.stringify(await ok({ type: 'popup.state', tabId: 1 })).includes('Left open'));
  await ok({ type: 'vault.move-later' });
  assert.deepEqual(held(), [false, false]);

  native.answer = null;
  await later(3_100);
  Object.assign(local, { vaultHostSeen: 'missing', vaultAppGone: true });
  await ok({ type: 'vault.set-mode', mode: 'browser' });
  assert.deepEqual((await ok({ type: 'popup.draft-list', tabId: 1 })), { locked: true, drafts: [], here: '' });
  await ok({ type: 'popup.unlock-password', password: MASTER });
  assert.deepEqual((await ok({ type: 'popup.draft-list', tabId: 1 })).drafts.map((d) => [d.id, d.title]), [[id, 'Left open']], 'as it was before');
});

test('the app locked while its connection was lost: the vault waiting to be moved locks too', async () => {
  await appAppears();
  assert.deepEqual(held(), [true, true]);
  const drop = () => native.port.onDisconnect.fns.forEach((f) => f({ error: { message: 'Native host has exited.' } }));
  drop();
  native.answer = appAnswers();
  await send({ type: 'popup.status' });
  await settle(30);
  assert.deepEqual(held(), [true, true], 'still unlocked there: still held here');
  drop();
  native.answer = appAnswers({ locked: true });
  await send({ type: 'popup.status' });
  await settle(30);
  assert.deepEqual(held(), [false, false]);
  assert.equal((await fails({ type: 'vault.move' })).code, 'verification_required');
});

test('a service worker that just started: the vault waiting to be moved still locks after 15 minutes at most', async () => {
  await appAppears({ settings: { vaultAutoLockMins: 0 } });
  assert.deepEqual(held(), [true, true]);
  const { fakeAgents } = await import('./helpers/fake-wasm.js');
  const first = onMessage;
  const before = fakeAgents.length;
  try {
    await import('../src/background.js?started-again');
    assert.notEqual(onMessage, first);
    await ok({ type: 'vault.move-targets' });
    assert.ok(fakeAgents.length > before, 'this worker opened the vault again');
    assert.deepEqual(fakeAgents.slice(before).map((a) => a.cfg.auto_lock_secs), fakeAgents.slice(before).map(() => 900));
  } finally {
    onMessage = first;
    delete local.vaultAutoLockMins;
  }
});

test('a vault that confirms each use is never kept unlocked for the move', async () => {
  await appAppears({ settings: { vaultVerifyEachFill: true } });
  delete local.vaultVerifyEachFill;
  assert.deepEqual(held(), [false, false]);
  assert.equal((await offer()).direct, false);
  assert.equal((await fails({ type: 'vault.move' })).code, 'verification_required');
});
