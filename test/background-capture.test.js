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

function agent(m, p) {
  if (m === 'unlock') { vault ??= saved; return {}; }
  if (m === 'status') return { features: [] };
  if (!vault) return LOCKED;
  const site = (it) => it.origin === new URL(p.url).origin;
  if (m === 'logins.find') return { items: vault.filter(site), pending_otp: null };
  if (m === 'logins.create') { vault.push({ id: `n${vault.length + 1}`, origin: new URL(p.url).origin, ...p.fields }); return { id: vault.at(-1).id }; }
  if (m === 'logins.update') { Object.assign(vault.find((it) => it.id === p.id), p.fields); return {}; }
  if (m === 'logins.delete') { vault = vault.filter((it) => it.id !== p.id); return {}; }
  if (m === 'logins.save') {
    const old = vault.find((it) => it.id === p.id);
    if (old) Object.assign(old, { password: p.password, username: p.username || old.username });
    else vault.push({ id: `s${vault.length + 1}`, origin: new URL(p.url).origin, username: p.username, password: p.password });
    return { id: (old || vault.at(-1)).id };
  }
  if (m === 'logins.save_check') {
    const items = vault.filter((it) => site(it) && it.id !== p.ignore_id);
    if (items.some((it) => it.password === p.password && (!p.username || it.username === p.username))) return { action: 'none' };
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
          queueMicrotask(() => {
            const out = agent(msg.method, msg.params);
            port.onMessage.fns.forEach((f) => f(out.__error ? { id: msg.id, error: out.__error } : { id: msg.id, result: out }));
          });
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
      query: async () => [], get: async (id) => ({ id }),
      sendMessage: async (tabId, msg, opts) => {
        tabMessages.push([tabId, msg, opts]);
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

beforeEach(() => {
  tab++;
  SITE = `https://site${tab}.example`; // usernames of a sign-up are kept per site, across tabs
  skew = 0;
  calls.length = 0;
  tabMessages.length = 0;
  vault = [];
  saved = [];
  frameAnswers = null;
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
  await send({ type: 'save.capture', username: 'ann@x.test' }, at(`${SITE}/join`));
  assert.equal(sentToTab('save.used').length, 1);
  assert.equal((await query()).username, 'ann@x.test');
  tab++;
  await draft('Generated-1');
  await send({ type: 'save.capture', username: 'ann@x.test' }, at(`${SITE}/join`));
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
  const step = (url) => send({ type: 'save.capture', username: 'ann@x.test' }, at(url));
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
  await send({ type: 'save.capture', username: 'first@x.test' }, at(`${SITE}/join`));
  tab++;
  await capture({ username: '', kind: 'signup' });
  assert.equal((await query()).username, 'first@x.test');
  await send({ type: 'save.capture', username: 'second@x.test' }, at(`${SITE}/join`));
  assert.equal((await query()).username, 'second@x.test');
  tab++;
  await send({ type: 'save.capture', username: 'third@x.test' }, at(`${SITE}/join`));
  tab++;
  await draft('Generated-0');
  await send({ type: 'save.capture', username: 'fourth@x.test' }, at(`${SITE}/join`));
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

test('generated for a username that is saved already: that login gets the password, no second one', async () => {
  vault = [{ id: 'old', origin: SITE, username: 'ann', password: 'Old-1' }];
  await draft('Generated-2');
  assert.equal(vault.length, 2);
  assert.equal(vault[0].password, 'Old-1', 'nothing before it was used');
  await capture({ kind: 'signup', password: 'Generated-2' });
  assert.equal(vault[0].password, 'Old-1');
  assert.equal((await query()).autosaved, 'updated');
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
  await send({ type: 'save.capture', username: 'ann@x.test' }, at(`${SITE}/join`));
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
