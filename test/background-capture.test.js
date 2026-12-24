// What the background keeps of a login until its outcome is known: how long, for which page and frame, once only, with
// the username of another step, and generated passwords that are saved at once or, while locked, at the unlock.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const evt = () => {
  const fns = [];
  return { addListener: (f) => fns.push(f), removeListener: () => {}, fns };
};
const calls = [];
const tabMessages = [];
const ports = [];
let onMessage;
let vault;          // the agent's logins, or null while locked
let frameAnswers;   // what a frame answers to `save.look`: forms, or null when it is gone
let tab = 100;
const LOCKED = { __error: { code: 'locked', message: 'Vault is locked' } };

let hook = null;    // answers instead of the agent
let slow = null;    // { method: ms }: the agent works on one request after the other, as one that writes the vault file
let queue = Promise.resolve();
let openVault = 'v1';
let tabUrl = null;  // where the tab is now
let openTabs = [];

function agent(m, p) {
  const other = hook?.(m, p);
  if (other) return other;
  if (m === 'vaults.own') return { vaults: [{ id: 'v1', name: 'Home', active: openVault === 'v1' }, { id: 'v2', name: 'Family', active: openVault === 'v2' }] };
  if (m === 'unlock' || m === 'unlock.hello') { vault ??= saved; return {}; }
  if (m === 'status') return { features: [] };
  if (!vault) return LOCKED;
  const site = (it) => it.origin === new URL(p.url).origin;
  if (m === 'logins.find') return { items: vault.filter(site), pending_otp: null };
  if (m === 'logins.create') { vault.push({ id: `n${vault.length + 1}`, origin: new URL(p.url).origin, ...p.fields }); return { id: vault.at(-1).id }; }
  if (m === 'logins.update') { Object.assign(vault.find((it) => it.id === p.id), p.fields); return {}; }
  if (m === 'logins.delete') { vault = vault.filter((it) => it.id !== p.id); return {}; }
  if (m === 'logins.save') {
    const named = p.id || !p.username ? null : vault.find((it) => site(it) && it.username === p.username);
    if (named?.password === p.password) return { id: named.id, unchanged: true };
    if (named && p.only_new) return { __error: { code: 'already_exists', message: 'x' } };
    const old = named || vault.find((it) => it.id === p.id);
    if (old) Object.assign(old, { password: p.password, username: p.username || old.username });
    else vault.push({ id: `s${vault.length + 1}`, origin: new URL(p.url).origin, username: p.username, password: p.password });
    return { id: (old || vault.at(-1)).id };
  }
  if (m === 'logins.save_check') {
    const items = vault.filter((it) => site(it) && it.id !== p.ignore_id);
    const same = items.find((it) => it.password === p.password && (!p.username || it.username === p.username));
    if (same) return { action: 'none', id: same.id };
    const named = items.find((it) => p.username && it.username === p.username) || (p.kind === 'change' && items.length === 1 ? items[0] : null);
    return named ? { action: 'update_password', id: named.id } : { action: 'save_new' };
  }
  return {};
}
let saved = [];

const realNow = Date.now;
let skew = 0;

before(async () => {
  Date.now = () => realNow() + skew;
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext', lastError: undefined,
      getURL: (p) => `chrome-extension://pass-ext/${p}`,
      connectNative: () => {
        const port = { onMessage: evt(), onDisconnect: evt(), disconnect() {} };
        port.postMessage = (msg) => {
          calls.push([msg.method, msg.params]);
          const reply = async () => {
            const out = await agent(msg.method, msg.params); // a promise: the app is asking the user
            // Its own unlock is told as an event as well.
            if (slow && msg.method === 'unlock.hello') port.onMessage.fns.forEach((f) => f({ event: 'lock_state', data: { locked: false } }));
            port.onMessage.fns.forEach((f) => f(out.__error ? { id: msg.id, error: out.__error } : { id: msg.id, result: out }));
          };
          if (slow) { const ms = slow[msg.method] ?? 1; queue = queue.then(() => settle(ms)).then(reply); }
          else queueMicrotask(reply);
        };
        ports.push(port);
        return port;
      },
      onMessage: { addListener: (f) => { onMessage = f; } },
      onInstalled: evt(), onStartup: evt(),
      sendMessage: async () => undefined,
    },
    alarms: { create: async () => {}, onAlarm: evt() },
    tabs: {
      onRemoved: evt(), onActivated: evt(), onUpdated: evt(),
      query: async () => openTabs, get: async (id) => ({ id, url: tabUrl || `${SITE}/home` }),
      sendMessage: async (tabId, msg, opts) => {
        tabMessages.push([tabId, msg, opts]);
        if (msg.type === 'save.recheck' && slow) setTimeout(() => query({ recheck: true }), 2);
        if (msg.type === 'save.look') {
          if (!frameAnswers) throw new Error('Receiving end does not exist.');
          await send({ type: 'save.looked', ...frameAnswers }, at(`${SITE}/frame`, { frameId: opts.frameId }));
        }
        return { ok: true };
      },
    },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: evt() },
    commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
    scripting: { executeScript: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), set: async () => {} }, onChanged: evt() },
  };
  await import('../src/background.js');
});
after(() => { Date.now = realNow; });

beforeEach(async () => {
  await queue; // what the last test still had under way
  tab++;
  SITE = `https://site${tab}.example`; // usernames of a sign-up are kept per site, across tabs
  skew = 0;
  calls.length = 0;
  tabMessages.length = 0;
  vault = [];
  saved = [];
  frameAnswers = null;
  hook = null;
  slow = null;
  openVault = 'v1';
  tabUrl = null;
  openTabs = [];
});

const send = (msg, sender) => new Promise((resolve) => {
  if (!onMessage(msg, { id: 'pass-ext', ...sender }, resolve)) resolve(undefined);
});
const at = (url, extra = {}) => ({ tab: { id: tab, url }, frameId: 0, url, ...extra });
let SITE;
const PW = 'Typed-Pw-77';
const capture = async (fields = {}, sender = at(`${SITE}/login`)) => (await send({ type: 'save.capture', username: 'ann', password: PW, kind: 'login', form: 'pw|email', ...fields }, sender)).result;
const query = async (extra = { sameDocument: true }, url = `${SITE}/home`) => (await send({ type: 'save.query', ...extra }, at(url))).result;
const draft = async (password, fields = {}) => send({ type: 'draft.save', username: '', password, kind: 'signup', ...fields }, at(`${SITE}/join`));
const callsOf = (m) => calls.filter((c) => c[0] === m).map((c) => c[1]);
const settle = (ms = 20) => new Promise((r) => { setTimeout(r, ms); });
const sentToTab = (type) => tabMessages.filter(([, m]) => m.type === type);
async function unlockVault() {
  vault = saved;
  for (const port of ports) port.onMessage.fns.forEach((f) => f({ event: 'lock_state', data: { locked: false } }));
  await settle();
}
const MIN = 60_000;

test('a sign-in waits 5 minutes for its outcome, a sign-up 10 (a code by e-mail comes in between)', async () => {
  await capture();
  skew = 4.9 * MIN;
  assert.ok(await query());
  tab++; skew = 0;
  await capture();
  skew = 5.1 * MIN;
  assert.equal(await query(), null);
  tab++; skew = 0;
  await capture({ kind: 'signup' });
  skew = 9.9 * MIN;
  assert.ok(await query());
  tab++; skew = 0;
  await capture({ kind: 'signup' });
  skew = 10.1 * MIN;
  assert.equal(await query(), null);
});

test('closing the tab forgets the login', async () => {
  await capture();
  for (const f of chrome.tabs.onRemoved.fns) f(tab);
  assert.equal(await query(), null);
});

test('save.drop takes back a login that wasn\'t offered yet, by its own id only', async () => {
  const { id } = await capture();
  await send({ type: 'save.drop', id: 'x' }, at(`${SITE}/login`));
  await send({ type: 'save.drop' }, at(`${SITE}/login`));
  assert.ok(await query({ sameDocument: true }), 'still there');
  await send({ type: 'save.drop', id }, at(`${SITE}/login`));
  assert.ok(await query({ newDocument: true }), 'on screen: the user answers it');
  tab++;
  const again = await capture();
  await send({ type: 'save.drop', id: again.id }, at(`${SITE}/login`));
  assert.equal(await query(), null);
});

test('the next page: refused by the same form, by a form with that username and by a sign-in page, not by another form', async () => {
  const page = (forms, extra = {}) => query({ newDocument: true, loginFormVisible: true, loginPath: false, forms, ...extra });
  await capture();
  assert.equal(await page([{ form: 'pw|email', username: '' }]), null);
  assert.equal(await page([{ form: 'key|partner', username: 'ANN' }]), null);
  assert.equal(await page([{ form: 'key|partner', username: '' }], { loginPath: true }), null);
  assert.ok(await page([{ form: 'key|partner', username: '' }]), 'a page that went on by itself');
});

test('a refused login is gone once the user goes on from that page', async () => {
  await capture();
  await send({ type: 'save.refused' }, at(`${SITE}/login`));
  assert.equal(await query({ newDocument: true, loginFormVisible: true, forms: [{ form: 'pw|email' }] }), null);
  await send({ type: 'save.refused' }, at(`${SITE}/login`, { frameId: 2 }));
  assert.ok(await query({ newDocument: true }), 'a frame says nothing about it, and neither did it before the page refused');
  tab++;
  await capture();
  await query({ newDocument: true, loginFormVisible: true, forms: [{ form: 'pw|email' }] });
  await send({ type: 'save.refused' }, at(`${SITE}/login`));
  assert.equal(await query({ newDocument: true }), null);
});

test('a frame: offered in the top frame of the same origin once the frame says so; another origin only on the next page', async () => {
  const frame = at(`${SITE}/frame`, { frameId: 7 });
  const { id } = await capture({}, frame);
  await send({ type: 'save.ready', id }, at(`${SITE}/frame`, { frameId: 8 }));
  await send({ type: 'save.ready', id: 'x' }, frame);
  assert.equal(sentToTab('save.used').length, 0, 'only that frame, only that login');
  await send({ type: 'save.ready', id }, frame);
  assert.deepEqual(sentToTab('save.used').map(([t, , o]) => [t, o]), [[tab, { frameId: 0 }]]);
  assert.equal(await query({ sameDocument: true }, 'https://other.example/'), null, 'another origin');
  assert.ok(await query({ sameDocument: true }));
});

test('a frame that is left: asked again when its form is back; nobody answers: it is gone, and the login was used', async () => {
  const frame = at(`${SITE}/frame`, { frameId: 7 });
  await capture({}, frame);
  frameAnswers = { loginFormVisible: true, forms: [{ form: 'pw|email', username: '' }] };
  await send({ type: 'save.left' }, frame);
  await settle(750);
  assert.equal(await query(), null, 'refused');
  tab++;
  await capture({}, frame.tab ? at(`${SITE}/frame`, { frameId: 7 }) : frame);
  frameAnswers = {};
  await send({ type: 'save.left' }, at(`${SITE}/frame`, { frameId: 7 }));
  await settle(750);
  assert.equal(sentToTab('save.used').length, 1, 'went on');
  tab++;
  await capture({}, at(`${SITE}/frame`, { frameId: 7 }));
  frameAnswers = null;
  await send({ type: 'save.left' }, at(`${SITE}/frame`, { frameId: 7 }));
  await settle(4400);
  assert.equal(sentToTab('save.used').length, 2, 'taken away');
});

test('the same sign-up password on its confirmation step: one login, its banner stays', async () => {
  const first = await capture({ kind: 'signup' });
  const banner = await query();
  assert.ok(banner);
  const second = await capture({ kind: 'signup', username: '' });
  assert.equal(second.id, first.id);
  assert.equal(await query(), null, 'asked once');
  const done = await send({ type: 'save.commit', token: banner.token }, at(`${SITE}/home`));
  assert.equal(done.ok, true);
  assert.equal(vault.length, 1);
});

test('answered with no: the next step doesn\'t ask again; another password does', async () => {
  await capture({ kind: 'signup' });
  await query();
  await send({ type: 'save.dismiss', answered: true }, at(`${SITE}/home`));
  await capture({ kind: 'signup' });
  assert.equal(await query(), null);
  await capture({ kind: 'signup', password: 'Another-Pw-1' });
  assert.ok(await query());
});

test('the username of the step after the password: the login, its banner and its draft get it', async () => {
  await capture({ kind: 'signup', username: '' });
  const nameless = await query();
  assert.equal(nameless.username, '');
  await send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, at(`${SITE}/join`));
  assert.equal(sentToTab('save.used').length, 1);
  assert.equal((await query()).username, 'ann@x.test');
  tab++;
  await draft('Generated-1');
  await send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, at(`${SITE}/join`));
  assert.deepEqual(vault.map((it) => [it.username, it.password]), [['ann@x.test', 'Generated-1']]);
  await send({ type: 'save.capture', username: 'newsletter@x.test' }, at(`${SITE}/join`));
  assert.equal(vault[0].username, 'ann@x.test', 'known already');
});

test('a sign-in without a username is not named by what is typed afterwards, nor by another site', async () => {
  await capture({ username: '' });
  await send({ type: 'save.capture', username: 'news@x.test' }, at(`${SITE}/home`));
  assert.equal((await query()).username, '');
  tab++;
  SITE = `https://site${tab}.example`;
  await capture({ kind: 'signup', username: '' });
  await send({ type: 'save.capture', username: 'x@other.test' }, at('https://other.example/'));
  assert.equal((await query()).username, '');
});

test('the username of an earlier step: 10 minutes on the site, 2 elsewhere; in another tab for a sign-up only', async () => {
  const step = (url) => send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, at(url));
  const name = async (kind = 'login') => { await capture({ username: '', kind }); return (await query())?.username; };
  await step(`${SITE}/login`);
  skew = 9 * MIN;
  assert.equal(await name(), 'ann@x.test');
  tab++;
  await step('https://sso.example/');
  skew += MIN;
  assert.equal(await name(), 'ann@x.test');
  tab++;
  await step('https://sso.example/');
  skew += 3 * MIN;
  assert.equal(await name(), '');
  tab++;
  await step(`${SITE}/join`);
  tab++;
  assert.equal(await name(), '', 'a sign-in in another tab');
  tab++;
  assert.equal(await name('signup'), 'ann@x.test', 'the link of the e-mail');
  tab++;
  await capture({ username: '', kind: 'signup' }, at(`${SITE}/login`, { tab: { id: tab, incognito: true } }));
  assert.equal((await query()).username, '', 'never from a normal window into a private one');
});

test('a username guessed from another tab gives way to the one typed later', async () => {
  await send({ type: 'save.capture', username: 'first@x.test', step: 'signup' }, at(`${SITE}/join`));
  tab++;
  await capture({ username: '', kind: 'signup' });
  assert.equal((await query()).username, 'first@x.test');
  await send({ type: 'save.capture', username: 'second@x.test', step: 'signup' }, at(`${SITE}/join`));
  assert.equal((await query()).username, 'second@x.test');
  tab++;
  await send({ type: 'save.capture', username: 'third@x.test', step: 'signup' }, at(`${SITE}/join`));
  tab++;
  await draft('Generated-0');
  await send({ type: 'save.capture', username: 'fourth@x.test', step: 'signup' }, at(`${SITE}/join`));
  assert.deepEqual(vault.map((it) => it.username), ['fourth@x.test']);
});

test('the account the page itself names counts after the step the user typed', async () => {
  await capture({ username: '', shown_username: 'page@x.test' });
  assert.equal((await query()).username, 'page@x.test');
  tab++;
  await send({ type: 'save.capture', username: 'typed@x.test' }, at(`${SITE}/login`));
  await capture({ username: '', shown_username: 'page@x.test' });
  assert.equal((await query()).username, 'typed@x.test');
});

test('generated for a username that is saved already: asked about, and Update leaves no second login', async () => {
  vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Old-1' }];
  await draft('Generated-2');
  await capture({ kind: 'signup', password: 'Generated-2' });
  const info = await query();
  assert.deepEqual([info.mode, info.autosaved], ['update', undefined]);
  assert.deepEqual(vault.map((it) => [it.id, it.password]), [['old', 'Old-1'], ['n2', 'Generated-2']], 'nothing before the click');
  await send({ type: 'save.commit', token: info.token }, at(`${SITE}/home`));
  await settle();
  assert.deepEqual(vault.map((it) => [it.id, it.password]), [['old', 'Generated-2']]);
});

test('a sign-in with another account leaves the draft of a sign-up alone', async () => {
  await draft('Generated-3', { username: 'ann' });
  await capture({ username: 'bob', password: 'Bobs-1', kind: 'login' });
  assert.equal((await query()).mode, 'save');
  assert.deepEqual(vault.map((it) => [it.username, it.password]), [['ann', 'Generated-3']]);
});

test('generated while locked: kept without asking for an unlock, the last one only, saved once at the unlock', async () => {
  vault = null;
  assert.deepEqual((await draft('Generated-4')).result, { held: true });
  assert.deepEqual((await draft('Generated-5')).result, { held: true });
  await send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, at(`${SITE}/join`));
  assert.equal(callsOf('unlock').length, 0);
  await unlockVault();
  assert.deepEqual(vault.map((it) => [it.username, it.password]), [['ann@x.test', 'Generated-5']]);
  assert.deepEqual(sentToTab('draft.saved').map(([t, m]) => [t, m.id]), [[tab, vault[0].id]]);
  await unlockVault();
  assert.equal(vault.length, 1);
});

test('generated and sent while locked: one login, whether the unlock or the banner\'s Save comes first', async () => {
  vault = null;
  await draft('Generated-6');
  await capture({ kind: 'signup', password: 'Generated-6' });
  assert.equal((await query()).mode, 'save');
  await unlockVault();
  assert.deepEqual(await query({ recheck: true }), { close: true });
  assert.deepEqual(vault.map((it) => [it.username, it.password]), [['ann', 'Generated-6']]);
  tab++;
  vault = null; saved = [];
  await draft('Generated-7');
  await capture({ kind: 'signup', password: 'Generated-7' });
  const banner = await query();
  assert.equal((await send({ type: 'save.commit', token: banner.token }, at(`${SITE}/home`))).ok, true);
  await unlockVault();
  assert.deepEqual(vault.map((it) => [it.username, it.password]), [['ann', 'Generated-7']]);
});

test('kept while locked: gone with its tab when it was never sent, saved when it was, and never after 30 minutes', async () => {
  const close = () => { for (const f of chrome.tabs.onRemoved.fns) f(tab); };
  vault = null;
  await draft('Generated-8');
  close();
  await unlockVault();
  assert.equal(vault.length, 0);
  tab++; vault = null;
  await draft('Generated-9');
  await capture({ kind: 'signup', password: 'Generated-9' });
  close();
  await unlockVault();
  assert.deepEqual(vault.map((it) => it.password), ['Generated-9']);
  assert.equal(sentToTab('draft.saved').length, 0, 'no page to tell');
  tab++; vault = null; saved = [];
  await draft('Generated-10');
  skew = 31 * MIN;
  await unlockVault();
  assert.equal(vault.length, 0);
});

test('Undo of one kept while locked: nothing is saved at the unlock', async () => {
  vault = null;
  await draft('Generated-11');
  assert.equal((await send({ type: 'draft.undo' }, at(`${SITE}/join`))).ok, true);
  await unlockVault();
  assert.equal(vault.length, 0);
});

test('a pasted password counts as generated only when Passyble copied it for this purpose', async () => {
  const pasted = async (password) => (await send({ type: 'generate.pasted', password }, at(`${SITE}/join`))).result.generated;
  assert.equal(await pasted('Popup-Made-1'), false);
  await send({ type: 'clipboard.copied', value: 'Popup-Made-1', generated: true }, { url: 'chrome-extension://pass-ext/src/popup/popup.html' });
  await send({ type: 'clipboard.copied', value: 'A-Saved-One', generated: true }, at(`${SITE}/join`));
  assert.equal(await pasted('Popup-Made-1'), true);
  assert.equal(await pasted('A-Saved-One'), false, 'a page\'s script can\'t say so');
});

// ---- nothing saved is lost, nothing saved is overwritten without a clear yes ----

const names = () => (vault || []).map((it) => [it.username, it.password]);
const typedOver = 'My-Own-Pw-1';

for (const ms of [1, 5, 15, 40, 100]) {
  test(`one unlock, noticed twice, while the save takes ${ms} ms: the login is there once and stays`, async () => {
    vault = null;
    await draft('Generated-R');
    await capture({ kind: 'signup', password: 'Generated-R' });
    assert.equal((await query()).mode, 'save');
    calls.length = 0;
    slow = { 'logins.create': ms, 'logins.save_check': 2 };
    await send({ type: 'unlock.hello' }, at(`${SITE}/home`));
    await settle(ms + 200);
    assert.deepEqual(names(), [['ann', 'Generated-R']]);
    assert.equal(callsOf('logins.create').length, 1);
    assert.equal(callsOf('logins.delete').length, 0);
  });
  test(`the same for a password change, ${ms} ms: the new password is kept and the old login stays until the answer`, async () => {
    vault = null;
    saved = [{ id: 'old', origin: SITE, username: 'ann', password: 'Old-1' }];
    await send({ type: 'draft.save', username: '', password: 'Generated-R', kind: 'change' }, at(`${SITE}/settings`));
    await capture({ kind: 'change', username: '', password: 'Generated-R' });
    await query();
    slow = { 'logins.create': ms, 'logins.save_check': 2 };
    await send({ type: 'unlock.hello' }, at(`${SITE}/home`));
    await settle(ms + 200);
    assert.deepEqual(names(), [['ann', 'Old-1'], ['', 'Generated-R']]);
  });
}

test('a draft is deleted only when another login is known to hold its password', async () => {
  await draft('Generated-1');
  hook = (m) => (m === 'logins.save_check' ? { action: 'none' } : null); // an answer without an id proves nothing
  await capture({ kind: 'change', password: 'Generated-1' });
  await query();
  await settle();
  assert.equal(callsOf('logins.delete').length, 0);
  assert.equal(vault.length, 1);
});

test('a sign-up without a username, with a password another login has: the draft stays', async () => {
  vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Reused-1' }];
  await draft('Generated-K');
  await capture({ kind: 'signup', username: '', password: 'Reused-1' });
  await query();
  await settle();
  assert.equal(vault.length, 2);
  assert.equal(callsOf('logins.delete').length, 0);
});

test('a saved login\'s password is never changed without a click; the generated one is kept whatever the answer', async () => {
  for (const [what, answer] of [
    ['ignored', () => {}],
    ['closed by itself', () => send({ type: 'save.dismiss' }, at(`${SITE}/home`))],
    ['Not now', () => send({ type: 'save.dismiss', answered: true }, at(`${SITE}/home`))],
  ]) {
    tab++;
    vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Good-1' }];
    await send({ type: 'draft.save', username: '', password: 'Generated-G', kind: 'change' }, at(`${SITE}/settings`));
    const { id } = await capture({ kind: 'change', username: '', password: 'Generated-G', strength: 'strong' });
    await send({ type: 'save.left', sure: true }, at(`${SITE}/settings`)); // what a page of the last version sends
    const info = await query({ sameDocument: true, id, sure: true });
    assert.deepEqual([info.mode, info.autosaved], ['update', undefined], what);
    await answer();
    await settle();
    assert.deepEqual(vault.map((it) => it.password), ['Good-1', 'Generated-G'], what);
  }
});

test('a guessed username never writes to that person\'s login: the banner asks', async () => {
  // The first step of a sign-in in another tab says nothing about a sign-up here.
  vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
  await send({ type: 'save.capture', username: 'ann', step: 'login' }, at(`${SITE}/login`));
  tab++;
  await draft('Generated-B');
  await capture({ kind: 'signup', username: '', password: 'Generated-B' }, at(`${SITE}/join`));
  await query();
  await settle();
  assert.equal(vault[0].password, 'Anns-1');
  assert.ok(vault.some((it) => it.password === 'Generated-B' && it.username !== 'ann'));
  // The step of a sign-up in another tab, and one typed on another site a moment ago: guesses.
  for (const [url, kind] of [[`${SITE}/join`, 'signup'], ['https://sso.example/', 'login']]) {
    tab++;
    vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
    await send({ type: 'save.capture', username: 'ann', step: 'signup' }, at(url));
    if (kind === 'signup') tab++;
    await send({ type: 'generate.filled', password: 'Generated-B' }, at(`${SITE}/join`));
    await capture({ kind, username: '', password: 'Generated-B' });
    const info = await query();
    await settle();
    assert.equal(info.mode, 'update', url);
    assert.equal(vault[0].password, 'Anns-1', url);
  }
});

for (const [what, answer] of [
  ['Not now', async () => { await query(); await send({ type: 'save.dismiss', answered: true }, at(`${SITE}/home`)); }],
  ['Never', async () => { const { token } = await query(); await send({ type: 'save.never', token }, at(`${SITE}/home`)); }],
  ['a refusal', async (id) => { await send({ type: 'save.drop', id }, at(`${SITE}/join`)); }],
]) {
  test(`a password typed over the generated one while locked: after ${what} it isn't saved at the unlock`, async () => {
    vault = null;
    await draft('Generated-A');
    const { id } = await capture({ kind: 'signup', password: typedOver, over: true });
    await answer(id);
    await unlockVault();
    assert.ok(!vault.some((it) => it.password === typedOver));
    assert.ok(!callsOf('logins.create').some((p) => p.fields.password === typedOver));
  });
}

test('a generated password the user says no to isn\'t saved at the unlock; one of a refused sign-up is kept', async () => {
  vault = null;
  await draft('Generated-A');
  await capture({ kind: 'signup', password: 'Generated-A' });
  await query();
  await send({ type: 'save.dismiss', answered: true }, at(`${SITE}/home`));
  await unlockVault();
  assert.deepEqual(names(), []);
  tab++;
  vault = null;
  await draft('Generated-B');
  const { id } = await capture({ kind: 'signup', password: 'Generated-B' });
  await send({ type: 'save.drop', id }, at(`${SITE}/join`));
  await unlockVault();
  assert.deepEqual(names(), [['ann', 'Generated-B']]);
});

test('kept while locked, its save declined or failed at the unlock: said on the page, kept, and saved later', async () => {
  for (const code of ['cancelled', 'internal']) {
    tab++;
    tabMessages.length = 0;
    calls.length = 0;
    vault = null;
    saved = [];
    await draft('Generated-E');
    calls.length = 0;
    hook = (m) => (m === 'logins.create' ? { __error: { code, message: 'no' } } : null);
    await unlockVault();
    await unlockVault(); // the second notice of the same unlock
    assert.equal(callsOf('logins.create').length, 1, 'asked once');
    const [, failed] = sentToTab('draft.waits').at(-1);
    assert.deepEqual([failed.origin, failed.error.code], [SITE, code]);
    assert.ok(!JSON.stringify(failed).includes('Generated-E'));
    hook = null;
    await send({ type: 'draft.retry' }, at(`${SITE}/home`));
    assert.deepEqual(names(), [['', 'Generated-E']]);
    assert.equal(sentToTab('draft.saved').length, 1);
  }
});

test('saving another login leaves the one kept while locked alone', async () => {
  vault = null;
  await draft('Generated-C');
  await capture({ kind: 'login', username: 'bob', password: 'Bobs-1' });
  const { token } = await query();
  await send({ type: 'save.commit', token }, at(`${SITE}/home`));
  await unlockVault();
  await settle();
  assert.deepEqual(names().sort(), [['', 'Generated-C'], ['bob', 'Bobs-1']]);
});

test('a second one generated while locked doesn\'t replace one that was sent already', async () => {
  vault = null;
  await draft('Generated-D1');
  await capture({ kind: 'signup', password: 'Generated-D1' });
  await query();
  await send({ type: 'save.dismiss' }, at(`${SITE}/home`));
  await draft('Generated-D2');
  await unlockVault();
  assert.deepEqual(names(), [['ann', 'Generated-D1'], ['', 'Generated-D2']]);
});

test('another account or vault: nothing kept or typed before gets into it', async () => {
  const popup = { url: 'chrome-extension://pass-ext/src/popup/popup.html' };
  vault = null;
  await draft('Generated-I');
  await capture({ username: 'bob', password: 'Bobs-1' });
  await send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, at(`${SITE}/join`));
  await send({ type: 'account.sign-out' }, popup);
  await unlockVault();
  assert.deepEqual(names(), []);
  assert.equal(await query(), null);
  tab++;
  await capture({ username: '', kind: 'signup' });
  assert.equal((await query()).username, '');
  // The vault switched in the app: it waits for its own.
  tab++;
  vault = null;
  await draft('Generated-V');
  await capture({ kind: 'login', username: 'bob', password: 'Bobs-2' });
  await query();
  openVault = 'v2';
  await unlockVault();
  await query({ recheck: true });
  assert.deepEqual(names(), []);
  assert.equal(await query(), null, 'nor is what was typed for the other vault offered');
  openVault = 'v1';
  vault = [];
  await unlockVault();
  assert.deepEqual(names(), [['', 'Generated-V']]);
});

test('"Saved" is told to the document that asked, or a page of its site, never to another site', async () => {
  vault = null;
  await draft('Generated-F');
  tabUrl = 'https://evil.example/';
  await unlockVault();
  assert.deepEqual(names(), [['', 'Generated-F']]);
  assert.equal(sentToTab('draft.saved').length, 0);
  tab++;
  tabUrl = null;
  vault = null;
  await send({ type: 'draft.save', username: '', password: 'Generated-F', kind: 'signup' }, at(`${SITE}/join`, { documentId: 'doc-1' }));
  await unlockVault();
  const [[, msg, opts]] = sentToTab('draft.saved');
  assert.deepEqual([msg.origin, opts], [SITE, { documentId: 'doc-1' }]);
});

test('usernames of a sign-up\'s first step: not across containers, and gone with the last private window', async () => {
  const where = (extra) => at(`${SITE}/join`, { tab: { id: tab, ...extra } });
  const step = (extra) => send({ type: 'save.capture', username: 'ann@x.test', step: 'signup' }, where(extra));
  const name = async (extra) => { tab++; await capture({ username: '', kind: 'signup' }, where(extra)); return (await query()).username; };
  await step({ cookieStoreId: 'firefox-container-1' });
  assert.equal(await name({ cookieStoreId: 'firefox-container-2' }), '');
  assert.equal(await name({ cookieStoreId: 'firefox-container-1' }), 'ann@x.test');
  await step({ incognito: true });
  const closed = tab;
  openTabs = [{ id: closed, incognito: true }, { id: 9000, incognito: true }, { id: 9001, incognito: false }];
  for (const f of chrome.tabs.onRemoved.fns) f(closed);
  await settle();
  assert.equal(await name({ incognito: true }), 'ann@x.test', 'another private tab is open');
  openTabs = [{ id: 9001, incognito: false }];
  for (const f of chrome.tabs.onRemoved.fns) f(tab);
  await settle();
  assert.equal(await name({ incognito: true }), '');
});

test('a login typed in a frame doesn\'t push out the one typed into the page, and is asked about after it', async () => {
  const frame = at(`${SITE}/frame`, { frameId: 4 });
  const top = await capture({ username: 'ann' });
  const inFrame = await capture({ username: 'bob', password: 'Bobs-1' }, frame);
  await send({ type: 'save.ready', id: inFrame.id }, frame);
  const first = await query({ sameDocument: true, id: top.id });
  assert.equal(first.username, 'ann');
  assert.equal((await send({ type: 'save.commit', token: first.token }, at(`${SITE}/home`))).ok, true);
  const second = await query();
  assert.equal(second.username, 'bob');
  await send({ type: 'save.commit', token: second.token }, at(`${SITE}/home`));
  assert.deepEqual(names(), [['ann', PW], ['bob', 'Bobs-1']]);
});

test('locking keeps a typed login waiting', async () => {
  await capture();
  vault = null;
  for (const port of ports) port.onMessage.fns.forEach((f) => f({ event: 'lock_state', data: { locked: true } }));
  await settle();
  assert.equal((await query()).mode, 'save');
});

test('typed over the generated password, sent by an unclear button: asked first; Save makes one login of it', async () => {
  await draft('Generated-L');
  await capture({ kind: 'signup', password: typedOver, over: true });
  const info = await query();
  assert.equal(info.mode, 'save');
  assert.deepEqual(names(), [['', 'Generated-L']], 'nothing overwritten before the answer');
  await send({ type: 'save.commit', token: info.token }, at(`${SITE}/home`));
  await settle();
  assert.deepEqual(names(), [['ann', typedOver]]);
});

test('a sign-out while a generated password is being saved: not kept for whoever unlocks next', async () => {
  vault = null;
  slow = { 'logins.create': 40 };
  const saving = draft('Generated-S');
  await settle(10);
  slow = null;
  await send({ type: 'account.sign-out' }, { url: 'chrome-extension://pass-ext/src/popup/popup.html' });
  await saving;
  await unlockVault();
  assert.deepEqual(names(), []);
});

// ---- names, vaults, prompts and frames ----

const popupPage = { url: 'chrome-extension://pass-ext/src/popup/popup.html' };
const ERR = (code) => ({ __error: { code, message: 'no' } });
const switchTo = async (id) => {
  hook = (m) => { if (m === 'vaults.switch') { openVault = id; return { switching: true }; } return null; };
  await send({ type: 'popup.switch-vault', id }, popupPage);
  hook = null;
};
/** A request the app answers only when `done` is called. */
const asking = (method) => {
  let done;
  const answer = new Promise((resolve) => { done = resolve; });
  hook = (m) => (m === method ? answer : null);
  return (out) => { hook = null; done(out); };
};

test('only a sign-up\'s step names the login sent before it; another one\'s name is at most shown', async () => {
  for (const step of ['', 'login']) {
    tab++;
    vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
    await draft('Generated-N');
    await send({ type: 'save.capture', username: 'ann', step }, at(`${SITE}/login`));
    assert.deepEqual(names(), [['ann', 'Anns-1'], ['', 'Generated-N']], step);
    // The same while locked.
    tab++;
    saved = vault = [];
    vault = null;
    await draft('Generated-N');
    await send({ type: 'save.capture', username: 'ann', step }, at(`${SITE}/login`));
    await unlockVault();
    assert.deepEqual(names(), [['', 'Generated-N']], step);
  }
});

test('a guessed username is shown in the banner of a sign-up, and in its draft only after Save', async () => {
  await send({ type: 'save.capture', username: 'ann', step: '' }, at(`${SITE}/start`));
  await draft('Generated-N');
  assert.deepEqual(names(), [['', 'Generated-N']]);
  await capture({ kind: 'signup', username: '', password: 'Generated-N' }, at(`${SITE}/join`));
  const info = await query();
  await settle();
  assert.deepEqual([info.mode, info.username], ['save', 'ann']);
  assert.deepEqual(names(), [['', 'Generated-N']]);
  await send({ type: 'save.commit', token: info.token }, at(`${SITE}/home`));
  await settle();
  assert.deepEqual(names(), [['ann', 'Generated-N']]);
});

test('a typed sign-up without a name, then ann\'s sign-in: ann\'s login stays, locked or not', async () => {
  for (const locked of [true, false]) {
    tab++;
    saved = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
    vault = locked ? null : saved;
    await capture({ kind: 'signup', username: '' }, at(`${SITE}/join`));
    await query();
    await send({ type: 'save.capture', username: 'ann', step: 'login' }, at(`${SITE}/login`));
    assert.equal(sentToTab('save.used').length, 0, 'the banner doesn\'t change under the pointer');
    await unlockVault();
    await query({ recheck: true });
    assert.deepEqual(names(), [['ann', 'Anns-1']]);
  }
});

for (const how of ['switch', 'sign-out']) {
  test(`Save clicked, and a ${how} while the app asks for the unlock: nothing is written, nothing typed comes back`, async () => {
    for (const generated of [true, false]) {
      tab++;
      openVault = 'v1';
      vault = null;
      saved = [];
      if (generated) await draft('Generated-6');
      await capture({ kind: 'signup', password: generated ? 'Generated-6' : PW }, at(`${SITE}/join`));
      const { token } = await query();
      const done = asking('unlock');
      const commit = send({ type: 'save.commit', token }, at(`${SITE}/home`));
      await settle();
      const answered = hook;
      if (how === 'switch') {
        hook = (m, p) => { if (m === 'vaults.switch') { openVault = 'v2'; return { switching: true }; } return answered(m, p); };
        await send({ type: 'popup.switch-vault', id: 'v2' }, popupPage);
      } else await send({ type: 'account.sign-out' }, popupPage);
      vault = [];
      done({});
      assert.equal((await commit).ok, false);
      await unlockVault();
      assert.deepEqual(names(), []);
      assert.equal(await query({ newDocument: true }), null);
      // A generated one made for the first vault is still there for it.
      openVault = 'v1';
      await unlockVault();
      assert.deepEqual(names(), how === 'switch' && generated ? [['ann', 'Generated-6']] : []);
    }
  });
}

test('the app has another vault open than the login was typed for: Save and the silent save write nothing', async () => {
  await capture();
  const { token } = await query();
  openVault = 'v2';
  assert.equal((await send({ type: 'save.commit', token }, at(`${SITE}/home`))).ok, false);
  assert.deepEqual(names(), []);
  tab++;
  openVault = 'v1';
  await send({ type: 'generate.filled', password: 'Generated-W' }, at(`${SITE}/join`));
  await capture({ kind: 'signup', password: 'Generated-W' });
  openVault = 'v2';
  assert.equal(await query(), null);
  assert.deepEqual(names(), []);
});

test('the app asks about one tab\'s kept password: other tabs are saved and asked about meanwhile', async () => {
  vault = null;
  await capture({ username: 'bob', password: 'Bobs-1' }, at(`${SITE}/login`));
  await query();
  const waiting = tab;
  tab++;
  await draft('Generated-1');
  const done = asking('logins.create');
  await unlockVault();
  assert.ok(sentToTab('save.recheck').some(([id]) => id === waiting), 'the other tab checks again');
  tab++;
  await capture();
  const banner = await Promise.race([query(), settle(500).then(() => 'late')]);
  assert.equal(banner.mode, 'save');
  const drafted = send({ type: 'draft.save', username: '', password: 'Generated-2', kind: 'signup' }, at('https://second.example/join'));
  await settle();
  assert.equal(callsOf('logins.create').at(-1).fields.password, 'Generated-2');
  done(ERR('cancelled'));
  await drafted;
});

test('kept while others are being saved: the unlock after that saves it too', async () => {
  vault = null;
  await draft('Generated-1');
  const done = asking('logins.create');
  await unlockVault();
  const first = tab++;
  hook = null;
  vault = null; // locked again while the app still asks
  await send({ type: 'draft.save', username: '', password: 'Generated-2', kind: 'signup' }, at('https://second.example/join'));
  await unlockVault();
  assert.ok(!names().some(([, pw]) => pw === 'Generated-2'), 'one at a time');
  tabMessages.length = 0;
  done(ERR('cancelled'));
  await settle();
  assert.ok(names().some(([, pw]) => pw === 'Generated-2'));
  assert.equal(sentToTab('draft.waits').filter(([id]) => id === first).length, 1, 'the declined one isn\'t asked about twice');
});

test('another vault and back: a password generated and sent for the first one waits for it', async () => {
  vault = null;
  await draft('Generated-S');
  await capture({ kind: 'signup', password: 'Generated-S' }, at(`${SITE}/join`));
  await switchTo('v2');
  await unlockVault();
  assert.deepEqual(names(), []);
  vault = null;
  await switchTo('v1');
  await unlockVault();
  assert.deepEqual(names(), [['ann', 'Generated-S']]);
  assert.equal(sentToTab('draft.saved').length, 1);
});

test('"Try again" while locked again: answered with that, not with silence', async () => {
  vault = null;
  await draft('Generated-T');
  hook = (m) => (m === 'logins.create' ? ERR('cancelled') : null);
  await unlockVault();
  hook = null;
  vault = null;
  assert.deepEqual((await send({ type: 'draft.retry' }, at(`${SITE}/join`))).result, { held: true });
});

test('the open vault can\'t be read at the unlock: asked again, then the page offers another try', async () => {
  for (const fails of [1, 9]) {
    tab++;
    tabMessages.length = 0;
    vault = null;
    await draft('Generated-V');
    let left = fails;
    hook = (m) => (m === 'vaults.own' && left-- > 0 ? ERR('internal') : null);
    await unlockVault();
    await settle(450);
    hook = null;
    const there = () => vault.filter((it) => it.password === 'Generated-V').length;
    assert.equal(there(), fails === 1 ? 1 : 0);
    assert.equal(sentToTab('draft.waits').filter(([id]) => id === tab).length, fails === 1 ? 0 : 1);
    if (fails === 1) { saved = []; continue; }
    await send({ type: 'draft.retry' }, at(`${SITE}/join`));
    assert.equal(there(), 1);
  }
});

test('made while nobody could say which vault is open: with several of them the open one is asked about', async () => {
  const own = (vaults) => (m) => (m === 'vaults.own' ? { vaults } : null);
  const two = [{ id: 'v1', name: 'Home', active: false }, { id: 'v2', name: 'Family', active: true }];
  for (const [vaults, asks] of [[two, true], [[two[1]], false], [undefined, false]]) {
    tab++;
    tabMessages.length = 0;
    saved = [];
    vault = null;
    hook = (m) => (m === 'vaults.own' ? ERR('internal') : null);
    await draft('Generated-U');
    hook = own(vaults);
    await unlockVault();
    assert.deepEqual(names(), asks ? [] : [['', 'Generated-U']]);
    if (!asks) continue;
    const [[, msg]] = sentToTab('draft.waits');
    assert.deepEqual([msg.vault, msg.origin, 'error' in msg], ['Family', SITE, false]);
    await send({ type: 'draft.retry', vault: true }, at(`${SITE}/join`));
    assert.deepEqual(names(), [['', 'Generated-U']]);
  }
});

test('frames never push out the page\'s own login, and it comes first on the next page', async () => {
  const frame = (n) => at('https://ad.example/f', { frameId: n });
  await capture();
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    const { id } = await capture({ username: 'x', password: `Frame-${n}` }, frame(n));
    if (n === 1) await send({ type: 'save.ready', id }, frame(n));
  }
  const info = await query({ newDocument: true });
  assert.equal(info.username, 'ann');
});

test('a frame that is left counts as used right away: asked about after the page\'s own', async () => {
  const frame = at(`${SITE}/frame`, { frameId: 4 });
  const { id } = await capture();
  await capture({ username: 'bob', password: 'Bobs-1' }, frame);
  const { token } = await query({ sameDocument: true, id });
  await send({ type: 'save.left' }, frame);
  await send({ type: 'save.commit', token }, at(`${SITE}/home`));
  assert.equal((await query()).username, 'bob');
});

test('a refused sign-up, generated again: the same login gets the new password', async () => {
  await draft('Generated-R1', { username: 'ann' });
  const { id } = await capture({ kind: 'signup', password: 'Generated-R1' });
  await send({ type: 'save.drop', id }, at(`${SITE}/join`));
  await draft('Generated-R2', { username: 'ann' });
  await capture({ kind: 'signup', password: 'Generated-R2' });
  assert.equal(await query(), null);
  assert.deepEqual(names(), [['ann', 'Generated-R2']]);
});

test('Save turns a draft into the login only when it was typed over in the same form', async () => {
  await draft('Generated-First'); // another sign-up, whose submit wasn't seen
  await capture({ kind: 'signup', username: 'second', password: typedOver });
  const { token } = await query();
  await send({ type: 'save.commit', token }, at(`${SITE}/home`));
  await settle();
  assert.deepEqual(names(), [['', 'Generated-First'], ['second', typedOver]]);
});

// ---- the app wasn't running, the banner's own question, a page that is left ----

const NOT_RUNNING = () => ERR('agent_unavailable');
const lockState = (locked) => ports.at(-1).onMessage.fns.forEach((f) => f({ event: 'lock_state', data: { locked } }));

test('sent while the app wasn\'t running, several vaults: saved into the vault that is opened, which the notice names', async () => {
  await send({ type: 'account.sign-out' }, popupPage); // what other tests left waiting
  for (const [what, leave] of [
    ['still there', () => {}],
    ['closed', () => chrome.tabs.onRemoved.fns.forEach((f) => f(tab))],
    ['elsewhere', () => { tabUrl = 'https://elsewhere.example/'; }],
    ['another vault chosen first', () => switchTo('v2')],
  ]) {
    tab++;
    tabMessages.length = 0;
    [saved, vault, tabUrl, openVault] = [[], null, null, 'v1'];
    hook = NOT_RUNNING;
    assert.equal((await draft('Generated-X')).ok, false);
    await capture({ kind: 'signup', password: 'Generated-X' }, at(`${SITE}/join`));
    hook = null;
    skew += 60_000;
    await leave();
    await unlockVault();
    await settle();
    assert.deepEqual(names(), [['ann', 'Generated-X']], what);
    assert.equal(sentToTab('draft.waits').length, 0, what);
    const there = { 'still there': ['Home'], 'another vault chosen first': ['Family'] }[what] || [];
    assert.deepEqual(sentToTab('draft.saved').map(([, m]) => m.vault), there, what);
  }
});

test('not sent, several vaults: asked only while its tab is on the site; sent after that, it needs no answer', async () => {
  hook = NOT_RUNNING;
  await draft('Generated-Y');
  hook = null;
  skew += 60_000;
  vault = null;
  await unlockVault();
  await settle();
  assert.deepEqual([names(), sentToTab('draft.waits').length], [[], 1]);
  await capture({ kind: 'signup', password: 'Generated-Y' }, at(`${SITE}/join`));
  await settle();
  assert.deepEqual(names().map(([, pw]) => pw), ['Generated-Y']);
  // Gone elsewhere without being sent: nobody to ask.
  tab++;
  [saved, vault] = [[], null];
  hook = NOT_RUNNING;
  await draft('Generated-Z');
  hook = null;
  skew += 60_000;
  tabUrl = 'https://elsewhere.example/';
  await unlockVault();
  await settle();
  assert.deepEqual(names(), [['', 'Generated-Z']]);
});

test('locked, "Save login?": a click that would change a saved login shows Update, and only its click writes', async () => {
  for (const fields of [{ kind: 'signup' }, { kind: 'change', username: '' }, { kind: 'signup', password: 'Generated-L' }]) {
    tab++;
    saved = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
    vault = null;
    if (fields.password) await draft(fields.password);
    await capture(fields, at(`${SITE}/join`));
    const info = await query();
    assert.equal(info.mode, 'save');
    const home = at(`${SITE}/home`);
    const { result } = await send({ type: 'save.commit', token: info.token }, home);
    assert.equal(result.ask.mode, 'update');
    assert.equal(vault[0].password, 'Anns-1');
    assert.equal(names().length, fields.password ? 2 : 1, 'the generated one is safe beside it');
    assert.equal((await send({ type: 'save.commit', token: info.token }, home)).ok, false, 'the first banner\'s click is used up');
    assert.equal(vault[0].password, 'Anns-1');
    assert.equal((await send({ type: 'save.commit', token: result.ask.token }, home)).ok, true);
    await settle();
    assert.deepEqual(names(), [['ann', fields.password || PW]]);
  }
});

test('"Save login?", then a sync brings a login of that username before the click: nothing is changed, Update asks', async () => {
  for (const password of [PW, 'Generated-N']) {
    tab++;
    vault = [];
    await capture({ kind: 'signup', password }, at(`${SITE}/join`));
    const info = await query();
    assert.equal(info.mode, 'save');
    vault.push({ id: 'synced', origin: SITE, username: 'ann', password: 'Anns-1' });
    const home = at(`${SITE}/home`);
    const { result } = await send({ type: 'save.commit', token: info.token }, home);
    assert.deepEqual([result.ask?.mode, result.ask?.username], ['update', 'ann']);
    assert.deepEqual([callsOf('logins.save').at(-1).only_new, names()], [true, [['ann', 'Anns-1']]]);
    assert.equal((await send({ type: 'save.commit', token: info.token }, home)).ok, false, 'the first click is used up');
    assert.equal((await send({ type: 'save.commit', token: result.ask.token }, home)).ok, true);
    assert.deepEqual([callsOf('logins.save').at(-1).id, names()], ['synced', [['ann', password]]]);
  }
});

test('Save for a form whose draft has that username already: the draft becomes the login, nothing is asked', async () => {
  await draft('Generated-D', { username: 'ann' });
  await capture({ kind: 'login', password: typedOver, over: true });
  const info = await query();
  assert.equal(info.mode, 'save');
  const { result } = await send({ type: 'save.commit', token: info.token }, at(`${SITE}/home`));
  assert.equal(result.ask, undefined);
  await settle();
  assert.deepEqual(names(), [['ann', typedOver]]);
});

test('the username came after the banner: a click on the old one never changes that person\'s login', async () => {
  for (const redrawn of [false, true]) {
    tab++;
    vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Anns-1' }];
    await capture({ kind: 'signup', username: '' }, at(`${SITE}/join`));
    const old = await query();
    await send({ type: 'save.capture', username: 'ann', step: 'signup' }, at(`${SITE}/join`));
    if (redrawn) await query(); // decided, but not on screen yet
    const res = await send({ type: 'save.commit', token: old.token }, at(`${SITE}/home`));
    if (redrawn) assert.equal(res.ok, false);
    else assert.equal(res.result.ask.mode, 'update');
    assert.deepEqual(names(), [['ann', 'Anns-1']]);
  }
});

test('the app starts: a call put off a moment ago isn\'t any more', async () => {
  const failed = async () => {
    vault = null;
    saved = [];
    hook = NOT_RUNNING;
    await draft('Generated-W');
    hook = null;
  };
  await failed();
  vault = saved;
  openVault = 'v1';
  lockState(false);
  await settle();
  assert.equal(sentToTab('draft.waits').length, 1, 'asked at once');
  tab++;
  await failed();
  vault = saved;
  assert.deepEqual((await send({ type: 'draft.retry', vault: true }, at(`${SITE}/join`))).ok, true);
  await settle();
  assert.equal(sentToTab('draft.waits').length, 2, '"Try again" isn\'t put off either');
});

test('the page is left while the app still compares: the next page gets that answer', async () => {
  const done = asking('logins.save_check');
  const { id } = await capture();
  const left = query({ sameDocument: true, id });
  await settle();
  const next = query({ newDocument: true });
  await settle();
  done({ action: 'save_new' });
  assert.equal((await left).mode, 'save');
  assert.equal((await next)?.mode, 'save');
  assert.equal(callsOf('logins.save_check').length, 1);
  const { result } = await send({ type: 'save.commit', token: (await next).token }, at(`${SITE}/home`));
  assert.equal(result.action, 'save_new');
});

test('another vault is chosen while the vault of a generated password is read: said, not promised', async () => {
  vault = null;
  const done = asking('vaults.own');
  const drafted = draft('Generated-V2');
  await settle();
  const reading = hook;
  hook = (m, p) => (m === 'vaults.switch' ? { switching: true } : reading(m, p));
  await send({ type: 'popup.switch-vault', id: 'v2' }, popupPage);
  done({ vaults: [] });
  const res = await drafted;
  assert.deepEqual([res.ok, res.error?.code], [false, 'locked']);
});
