// HTTP sign-in prompts (src/background/http-auth.js) with a fake agent and a fake browser: credentials only
// after a click on Sign in, and the browser's own dialog for proxies, repeats, no logins, a closed window and
// the 60 second limit. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HTTP_AUTH_PAGE, HTTP_AUTH_TIMEOUT_MS, authOrigin, createHttpAuth, decideAuth, isPlainHttp, pruneSeen } from '../src/background/http-auth.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

function challenge(over = {}) {
  return {
    requestId: '101', url: 'https://router.example:8443/admin/', tabId: 7, frameId: 0, type: 'main_frame', method: 'GET',
    scheme: 'basic', realm: 'Router', isProxy: false, challenger: { host: 'router.example', port: 8443 }, ...over,
  };
}

const LOGINS = [
  { id: 'a', title: 'Router', username: 'admin', has_totp: false, has_passkey: false },
  { id: 'b', title: 'Router (guest)', username: '', has_totp: false, has_passkey: false },
];

function harness({ gecko = false, safari = false, found = { items: LOGINS, pending_otp: null, locked: false }, fill = null, locked = false } = {}) {
  const calls = [];
  const listeners = { auth: [], error: [], removed: [] };
  const windows = [];
  const removed = [];
  const timers = [];
  let clock = 1_000_000;
  let nextWindow = 50;
  const state = { locked, unlocks: 0 };
  const api = {
    webRequest: {
      onAuthRequired: { addListener: (fn, filter, spec) => listeners.auth.push({ fn, filter, spec }) },
      onErrorOccurred: { addListener: (fn, filter) => listeners.error.push({ fn, filter }) },
    },
    windows: {
      create: async (opts) => { const w = { id: nextWindow++, ...opts }; windows.push(w); return w; },
      get: async () => ({ left: 100, top: 50, width: 1200, height: 800 }),
      remove: async (id) => { removed.push(id); },
      onRemoved: { addListener: (fn) => listeners.removed.push(fn) },
    },
    tabs: { get: async (id) => ({ id, windowId: 3 }) },
    runtime: { getURL: (p) => `chrome-extension://pass-ext/${p}` },
  };
  const agent = async (method, params = {}, opts = {}) => {
    calls.push({ method, params, opts });
    if (method === 'logins.find') {
      if (state.locked) throw Object.assign(new Error('Vault is locked'), { code: 'locked' });
      return typeof found === 'function' ? found(params) : found;
    }
    if (method === 'unlock') { state.locked = false; state.unlocks++; return { locked: false }; }
    if (method === 'logins.fill') {
      if (state.locked) throw Object.assign(new Error('Vault is locked'), { code: 'locked' });
      return fill ? fill(params) : { username: params.id === 'a' ? 'admin' : '', password: `pw-${params.id}`, totp: null };
    }
    throw new Error(`unexpected ${method}`);
  };
  const withUnlock = async (fn, opts) => {
    try { return await fn(); } catch (err) {
      if (err.code !== 'locked') throw err;
      calls.push({ method: 'withUnlock', opts });
      await agent('unlock', {});
      return fn();
    }
  };
  let n = 0;
  const auth = createHttpAuth({
    api, agent, withUnlock, gecko, safari,
    now: () => clock,
    timers: {
      setTimeout: (fn, ms) => { const t = { fn, at: clock + ms, done: false }; timers.push(t); return t; },
      clearTimeout: (t) => { if (t) t.done = true; },
    },
    token: () => `tok${++n}`,
  });
  const advance = (ms) => {
    clock += ms;
    for (const t of timers) if (!t.done && t.at <= clock) { t.done = true; t.fn(); }
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  /** Fires the challenge the way the browser does and resolves with the BlockingResponse. */
  const fire = (details) => {
    const l = listeners.auth[0];
    if (gecko) return l.fn(details);
    return new Promise((resolve) => { l.fn(details, resolve); });
  };
  const page = (type, msg = {}) => auth.pageHandlers[type]({ type, ...msg });
  const opened = async () => {
    for (let i = 0; i < 20 && !windows.length; i++) await tick();
    for (let i = 0; i < 5; i++) await tick();
    return windows.at(-1);
  };
  return { auth, api, calls, listeners, windows, removed, advance, fire, page, opened, state, tick, setClock: (v) => { clock = v; } };
}

test('origins: scheme, host and port; only http and https', () => {
  assert.equal(authOrigin('https://router.example:8443/admin/?x=1#y'), 'https://router.example:8443');
  assert.equal(authOrigin('https://router.example:443/admin/'), 'https://router.example', 'default port left out');
  assert.equal(authOrigin('http://192.168.1.1/'), 'http://192.168.1.1');
  assert.equal(authOrigin('http://Router.Example:8080'), 'http://router.example:8080');
  for (const bad of ['ftp://router.example/', 'file:///C:/x', 'chrome://settings', 'not a url', '', null]) assert.equal(authOrigin(bad), null, String(bad));
  assert.equal(isPlainHttp('http://router.example'), true);
  assert.equal(isPlainHttp('https://router.example'), false);
  for (const local of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:8080', 'http://app.localhost']) {
    assert.equal(isPlainHttp(local), false, `${local}: never leaves this computer`);
  }
});

test('decision: proxies, repeated requests, other schemes and resource types go to the browser dialog', () => {
  assert.deepEqual(decideAuth(challenge()), { prompt: true, origin: 'https://router.example:8443', insecure: false });
  assert.equal(decideAuth(challenge({ url: 'http://nas.example/' , challenger: { host: 'nas.example', port: 80 } })).insecure, true);
  assert.equal(decideAuth(challenge({ isProxy: true })).reason, 'proxy');
  assert.equal(decideAuth(challenge(), { seen: new Map([['101', 1]]) }).reason, 'repeat');
  assert.equal(decideAuth(challenge({ tabId: -1 })).reason, 'no_tab');
  assert.equal(decideAuth(challenge({ type: 'image' })).reason, 'type');
  assert.equal(decideAuth(challenge({ type: 'sub_frame' })).prompt, true);
  assert.equal(decideAuth(challenge({ scheme: 'ntlm' })).reason, 'scheme');
  assert.equal(decideAuth(challenge({ scheme: 'Digest' })).prompt, true);
  assert.equal(decideAuth(challenge({ url: 'ftp://router.example/' })).reason, 'url');
  assert.equal(decideAuth(challenge({ challenger: { host: 'other.example', port: 443 } })).reason, 'challenger');
  assert.equal(decideAuth(null).reason, 'invalid');
});

test('seen request ids are forgotten after 10 minutes and capped', () => {
  const seen = new Map([['old', 0], ['new', 9 * 60_000]]);
  pruneSeen(seen, 10 * 60_000 + 1);
  assert.deepEqual([...seen.keys()], ['new']);
  const many = new Map(Array.from({ length: 600 }, (_, i) => [String(i), 1]));
  pruneSeen(many, 2);
  assert.equal(many.size, 500);
  assert.equal(many.has('599'), true, 'the newest stay');
});

test('Chromium: asyncBlocking on http and https main frames and frames; the manifest has the permissions', () => {
  const h = harness();
  assert.equal(h.auth.enabled, true);
  assert.equal(h.listeners.auth.length, 1);
  assert.deepEqual(h.listeners.auth[0].spec, ['asyncBlocking']);
  assert.deepEqual(h.listeners.auth[0].filter, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] });
  for (const p of ['webRequest', 'webRequestAuthProvider']) assert.ok(manifest.permissions.includes(p), p);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>'], 'onAuthRequired needs host access: no new host permission');
});

test('Firefox: "blocking" and the listener returns a Promise', async () => {
  const h = harness({ gecko: true, found: { items: [], pending_otp: null, locked: false } });
  assert.deepEqual(h.listeners.auth[0].spec, ['blocking']);
  const ret = h.listeners.auth[0].fn(challenge());
  assert.ok(ret instanceof Promise);
  assert.deepEqual(await ret, {});
});

test('Safari, or a browser without webRequest: no listener, the browser dialog stays', () => {
  const h = harness({ safari: true });
  assert.equal(h.auth.enabled, false);
  assert.equal(h.listeners.auth.length, 0);
  const bare = createHttpAuth({ api: { runtime: {} }, agent: async () => ({}), withUnlock: (fn) => fn() });
  assert.equal(bare.enabled, false);
});

test('no saved login for the origin: the browser dialog, no window', async () => {
  const h = harness({ found: { items: [], pending_otp: null, locked: false } });
  assert.deepEqual(await h.fire(challenge()), {});
  assert.equal(h.windows.length, 0);
  const find = h.calls.find((c) => c.method === 'logins.find');
  assert.equal(find.params.url, 'https://router.example:8443/', 'the origin only, never the path');
  assert.equal(find.opts.automatic, true);
});

test('Passyble not running: the browser dialog', async () => {
  const h = harness({ found: () => { throw Object.assign(new Error('not running'), { code: 'agent_unavailable' }); } });
  assert.deepEqual(await h.fire(challenge()), {});
  assert.equal(h.windows.length, 0);
});

test('proxies and non-document requests never reach the agent', async () => {
  const h = harness();
  assert.deepEqual(await h.fire(challenge({ isProxy: true })), {});
  assert.deepEqual(await h.fire(challenge({ requestId: '102', type: 'xmlhttprequest' })), {});
  assert.equal(h.calls.length, 0);
});

test('Sign in: the picked login\'s username and password go to the browser, only after the click', async () => {
  const h = harness();
  let answer = null;
  const pending = h.fire(challenge()).then((r) => { answer = r; });
  const win = await h.opened();
  assert.equal(win.type, 'popup');
  assert.equal(win.url, `chrome-extension://pass-ext/${HTTP_AUTH_PAGE}#tok1`);
  assert.equal(win.focused, true);
  assert.equal(answer, null, 'nothing answered before a click');
  assert.equal(h.calls.some((c) => c.method === 'logins.fill'), false, 'no fill before a click');

  const view = await h.page('httpauth.get', { token: 'tok1' });
  assert.deepEqual(view, {
    origin: 'https://router.example:8443', host: 'router.example:8443', insecure: false, locked: false,
    items: [{ id: 'a', title: 'Router', username: 'admin' }, { id: 'b', title: 'Router (guest)', username: '' }],
  });
  assert.equal(JSON.stringify(view).includes('pw-'), false, 'no password reaches the page');

  await assert.rejects(h.page('httpauth.sign-in', { token: 'tok1', id: 'zzz' }), { code: 'invalid_params' }, 'only a login the prompt listed');
  await assert.rejects(h.page('httpauth.sign-in', { token: 'nope', id: 'a' }), { code: 'not_found' });
  assert.deepEqual(await h.page('httpauth.sign-in', { token: 'tok1', id: 'a' }), { done: true });
  await pending;
  assert.deepEqual(answer, { authCredentials: { username: 'admin', password: 'pw-a' } });
  const fill = h.calls.find((c) => c.method === 'logins.fill');
  assert.deepEqual(fill.params, { url: 'https://router.example:8443', id: 'a' }, 'the fill path checks the login against the origin');
  assert.deepEqual(h.removed, [win.id], 'the window closes');
  assert.equal(h.auth.pending.size, 0);
});

test('the same request challenged again (wrong credentials): the browser dialog', async () => {
  const h = harness();
  const first = h.fire(challenge());
  await h.opened();
  await h.page('httpauth.sign-in', { token: 'tok1', id: 'a' });
  await first;
  const before = h.calls.length;
  assert.deepEqual(await h.fire(challenge()), {});
  assert.equal(h.windows.length, 1, 'no second window');
  assert.equal(h.calls.length, before, 'no lookup');
  // A new request (a new page load) asks again.
  const next = h.fire(challenge({ requestId: '202' }));
  await h.opened();
  assert.equal(h.windows.length, 2);
  await h.page('httpauth.browser', { token: 'tok2' });
  assert.deepEqual(await next, {});
});

test('a repeat after the browser dialog was chosen also stays with the browser', async () => {
  const h = harness({ found: { items: [], pending_otp: null, locked: false } });
  await h.fire(challenge());
  assert.deepEqual(await h.fire(challenge()), {});
  assert.equal(h.calls.filter((c) => c.method === 'logins.find').length, 1);
});

test('"Use browser dialog" and Escape: the browser dialog, the window closes', async () => {
  const h = harness();
  const answer = h.fire(challenge());
  const win = await h.opened();
  assert.deepEqual(await h.page('httpauth.browser', { token: 'tok1' }), {});
  assert.deepEqual(await answer, {});
  assert.deepEqual(h.removed, [win.id]);
  assert.deepEqual(await h.page('httpauth.browser', { token: 'tok1' }), {}, 'twice is harmless');
  await assert.rejects(h.page('httpauth.get', { token: 'tok1' }), { code: 'not_found' });
});

test('closing the window: the browser dialog, and a Sign in that finishes later sends nothing', async () => {
  let release;
  const h = harness({ fill: (p) => new Promise((r) => { release = () => r({ username: 'admin', password: 'pw-a' }); }) });
  const answer = h.fire(challenge());
  const win = await h.opened();
  const signIn = h.page('httpauth.sign-in', { token: 'tok1', id: 'a' });
  await h.tick();
  for (const fn of h.listeners.removed) fn(win.id);
  assert.deepEqual(await answer, {});
  assert.deepEqual(h.removed, [], 'closed by the user already');
  release();
  await assert.rejects(signIn, { code: 'not_found' });
});

test('after 60 seconds: the browser dialog and the window closes', async () => {
  const h = harness();
  const answer = h.fire(challenge());
  const win = await h.opened();
  h.advance(HTTP_AUTH_TIMEOUT_MS - 1);
  assert.equal(h.auth.pending.size, 1);
  h.advance(1);
  assert.deepEqual(await answer, {});
  assert.deepEqual(h.removed, [win.id]);
  await assert.rejects(h.page('httpauth.sign-in', { token: 'tok1', id: 'a' }), { code: 'not_found' });
});

test('the 60 seconds count from the challenge, lookup included', async () => {
  const h = harness();
  let clock = 0;
  const slow = createHttpAuth({
    api: h.api, withUnlock: (fn) => fn(), now: () => clock, token: () => 'slow',
    agent: async (m) => { if (m === 'logins.find') { clock += HTTP_AUTH_TIMEOUT_MS; return { items: LOGINS }; } return {}; },
    timers: { setTimeout: () => null, clearTimeout: () => {} },
  });
  assert.deepEqual(await slow.handle(challenge()), {});
  assert.equal(slow.pending.size, 0);
});

test('a request that fails while the window is up (the tab navigated) closes it', async () => {
  const h = harness();
  const answer = h.fire(challenge());
  const win = await h.opened();
  h.listeners.error[0].fn({ requestId: '999' });
  assert.equal(h.auth.pending.size, 1, 'another request');
  h.listeners.error[0].fn({ requestId: '101' });
  assert.deepEqual(await answer, {});
  assert.deepEqual(h.removed, [win.id]);
});

test('plain http: the prompt warns', async () => {
  const h = harness();
  h.fire(challenge({ url: 'http://nas.example/share/', challenger: { host: 'nas.example', port: 80 } }));
  await h.opened();
  const view = await h.page('httpauth.get', { token: 'tok1' });
  assert.equal(view.insecure, true);
  assert.equal(view.host, 'nas.example');
});

test('locked: the prompt offers Unlock, then lists the logins', async () => {
  const h = harness({ locked: true });
  const answer = h.fire(challenge());
  await h.opened();
  assert.deepEqual(await h.page('httpauth.get', { token: 'tok1' }), {
    origin: 'https://router.example:8443', host: 'router.example:8443', insecure: false, locked: true, items: [],
  });
  const view = await h.page('httpauth.unlock', { token: 'tok1' });
  assert.equal(h.state.unlocks, 1);
  assert.equal(view.locked, false);
  assert.equal(view.items.length, 2);
  await h.page('httpauth.sign-in', { token: 'tok1', id: 'b' });
  assert.deepEqual(await answer, { authCredentials: { username: '', password: 'pw-b' } });
});

test('locked, and after unlocking there is no login for the site: the browser dialog', async () => {
  const h = harness({ locked: true, found: { items: [], locked: false } });
  const answer = h.fire(challenge());
  const win = await h.opened();
  const view = await h.page('httpauth.unlock', { token: 'tok1' });
  assert.equal(view.ended, true);
  assert.deepEqual(await answer, {});
  assert.deepEqual(h.removed, [win.id]);
});

test('soft-locked: the kept list shows, and Sign in unlocks first through the fill path (for that login)', async () => {
  const h = harness({ found: { items: LOGINS, locked: true } });
  h.state.locked = false;
  const answer = h.fire(challenge());
  await h.opened();
  const view = await h.page('httpauth.get', { token: 'tok1' });
  assert.equal(view.locked, true);
  assert.equal(view.items.length, 2);
  h.state.locked = true; // the fill finds it locked
  await h.page('httpauth.sign-in', { token: 'tok1', id: 'a' });
  const unlock = h.calls.find((c) => c.method === 'withUnlock');
  assert.deepEqual(unlock.opts, { forItem: 'a' }, 'with "Confirm each fill" the unlock is that fill\'s check');
  assert.deepEqual(await answer, { authCredentials: { username: 'admin', password: 'pw-a' } });
});

test('a fill the user cancels (Windows Hello, master password check) keeps the prompt open', async () => {
  let cancel = true;
  const h = harness({ fill: (p) => {
    if (cancel) throw Object.assign(new Error('Cancelled'), { code: 'cancelled' });
    return { username: 'admin', password: 'pw-a' };
  } });
  const answer = h.fire(challenge());
  await h.opened();
  await assert.rejects(h.page('httpauth.sign-in', { token: 'tok1', id: 'a' }), { code: 'cancelled' });
  assert.equal(h.auth.pending.size, 1);
  cancel = false;
  await h.page('httpauth.sign-in', { token: 'tok1', id: 'a' });
  assert.deepEqual(await answer, { authCredentials: { username: 'admin', password: 'pw-a' } });
});

test('several requests of one tab for the same origin share one window and one answer', async () => {
  const h = harness();
  const one = h.fire(challenge());
  await h.opened();
  const two = h.fire(challenge({ requestId: '102', type: 'sub_frame' }));
  await h.tick();
  assert.equal(h.windows.length, 1);
  await h.page('httpauth.sign-in', { token: 'tok1', id: 'a' });
  assert.deepEqual(await one, { authCredentials: { username: 'admin', password: 'pw-a' } });
  assert.deepEqual(await two, { authCredentials: { username: 'admin', password: 'pw-a' } });
});

test('ping keeps the request known while the page is open', async () => {
  const h = harness();
  h.fire(challenge());
  await h.opened();
  assert.deepEqual(await h.page('httpauth.ping', { token: 'tok1' }), {});
  h.advance(HTTP_AUTH_TIMEOUT_MS);
  await assert.rejects(h.page('httpauth.ping', { token: 'tok1' }), { code: 'not_found' });
});

test('a frozen or slow app does not hold the page: after 5 s the browser asks itself', async () => {
  const h = harness({ found: () => new Promise(() => {}) });
  const answer = h.fire(challenge());
  await h.tick();
  h.advance(4900);
  await h.tick();
  assert.equal(await Promise.race([answer, h.tick().then(() => 'waiting')]), 'waiting');
  h.advance(200);
  assert.deepEqual(await answer, {});
  assert.equal(h.windows.length, 0);
});
