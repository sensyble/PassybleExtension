// A fill the user asked for that reaches no field says so; a 2FA code alone counts as filled.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://github.com/login', pretendToBeVisual: true });
const w = dom.window;
w.Element.prototype.getBoundingClientRect = function () {
  return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30, x: 10, y: 10 };
};
const texts = [];
const attachShadow = w.Element.prototype.attachShadow;
w.Element.prototype.attachShadow = function (init) {
  const root = attachShadow.call(this, init);
  new w.MutationObserver(() => texts.push(root.textContent)).observe(root, { childList: true, subtree: true });
  return root;
};

let creds = { username: 'octo', password: 'hunter2', totp: { code: '123456', period: 30, remaining_secs: 20 } };
let main;
let listener;
const command = (msg) => new Promise((resolve) => listener(msg, { id: 'pass-ext' }, resolve));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  Object.assign(globalThis, { window: w, document: w.document, location: w.location, history: w.history, Node: w.Node,
    MutationObserver: w.MutationObserver, requestAnimationFrame: w.requestAnimationFrame.bind(w), getComputedStyle: w.getComputedStyle.bind(w) });
  const answers = {
    'otp.context': () => ({ pending: null, offer: false, autoFillOtp: false, otpFieldElsewhere: false, items: [] }),
    'logins.find': () => ({ items: [{ id: 'gh', title: 'GitHub', username: 'octo' }], pending_otp: null }),
    'logins.fill': () => creds, 'logins.fill_cross': () => creds, 'save.query': () => null,
  };
  globalThis.chrome = {
    runtime: { id: 'pass-ext', sendMessage: async (msg) => ({ ok: true, result: answers[msg.type] ? answers[msg.type](msg) : {} }),
      onMessage: { addListener: (f) => { listener = f; } } },
    storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
  };
  main = await import('../src/content/main.js');
  await main.start();
});
after(() => { main.stop(); w.close(); });

async function page(html) {
  w.document.body.innerHTML = html;
  await tick(300);
  texts.length = 0;
}
const NOTE = /Couldn't fill this form/;

test('a page with a 2FA field only: the popup hears "filled" for a login and for another site\'s login', async () => {
  await page('<form><p>Enter the code from your authenticator app</p><input name="otp" autocomplete="one-time-code"><button>Verify</button></form>');
  assert.deepEqual(await command({ type: 'cmd.fill-item', id: 'gh' }), { ok: true });
  assert.equal(w.document.querySelector('[name=otp]').value, '123456');
  w.document.querySelector('[name=otp]').value = '';
  assert.deepEqual(await command({ type: 'cmd.fill-cross', id: 'other' }), { ok: true });
  assert.equal(texts.some((x) => NOTE.test(x)), false);
});

test('"Fill on this page": the popup, still open, hears why nothing was filled', async () => {
  await page('<p>Nothing to sign in to</p>');
  assert.equal((await command({ type: 'cmd.fill-cross', id: 'other' })).error.reason, 'no_login_form');
  assert.ok(texts.some((x) => /No login form found on this page/.test(x)), 'the page says it as before');
  await page('<form><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form>');
  for (const el of w.document.querySelectorAll('input')) el.addEventListener('input', () => { el.value = ''; });
  assert.equal((await command({ type: 'cmd.fill-cross', id: 'other' })).error.reason, 'not_filled');
});

test('fields that take nothing: the shortcut and "Fill on this page" say so on the page', async () => {
  const form = '<form><h1>Sign in</h1><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form>';
  const refuse = () => { for (const el of w.document.querySelectorAll('input')) el.addEventListener('input', () => { el.value = ''; }); };
  creds = { username: 'octo', password: 'hunter2', totp: null };
  for (const type of ['cmd.fill-login', 'cmd.fill-cross']) {
    await page(form);
    refuse();
    await command({ type, id: 'gh' });
    await tick(20);
    assert.ok(texts.some((x) => NOTE.test(x)), type);
  }
  await page(form);
  await command({ type: 'cmd.fill-login' });
  await tick(20);
  assert.equal(w.document.querySelector('[name=password]').value, 'hunter2');
  assert.equal(texts.some((x) => NOTE.test(x)), false);
});
