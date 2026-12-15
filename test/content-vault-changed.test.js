// An edit made elsewhere (the popup, the desktop app, another browser) reaches an inline menu that is already open:
// the background forwards the agent's `vault_changed` and the menu asks for its list again, in place.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { dispatchTrusted } from './helpers/dom.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://github.com/login', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;

w.Element.prototype.getBoundingClientRect = function () {
  return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30, x: 10, y: 10 };
};
const shadowRoots = new Map();
const attachShadow = w.Element.prototype.attachShadow;
w.Element.prototype.attachShadow = function (init) {
  const root = attachShadow.call(this, init);
  shadowRoots.set(this, root);
  return root;
};

const sent = [];
let runtimeListener;
let items = [
  { id: 'gh', title: 'GitHub', username: 'octo', has_totp: false, has_passkey: false },
  { id: 'work', title: 'GitHub work', username: 'alice@corp.example', has_totp: false, has_passkey: false },
];
const responses = {
  'otp.context': () => ({ ok: true, result: { pending: null, offer: false, autoFillOtp: false, otpFieldElsewhere: false, items: [] } }),
  'logins.find': () => ({ ok: true, result: { items, pending_otp: null, locked: false } }),
  'save.query': () => ({ ok: true, result: null }),
};

let main;
before(async () => {
  Object.assign(globalThis, {
    window: w, document: doc, location: w.location, history: w.history, Node: w.Node,
    MutationObserver: w.MutationObserver, requestAnimationFrame: w.requestAnimationFrame.bind(w),
    getComputedStyle: w.getComputedStyle.bind(w),
  });
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext',
      sendMessage: async (msg) => {
        sent.push(msg);
        const fn = responses[msg.type];
        return fn ? fn(msg) : { ok: true, result: {} };
      },
      onMessage: { addListener: (f) => { runtimeListener = f; } },
    },
    storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
  };
  main = await import('../src/content/main.js');
  await main.start();
});

after(() => {
  main.stop();
  w.close();
});

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const rootOf = (tag) => shadowRoots.get(doc.querySelector(tag));
const entries = () => (doc.querySelector('pass-menu') ? [...rootOf('pass-menu').querySelectorAll('.item')] : []);
const subtitles = () => entries().map((el) => el.querySelector('.sub, .subtitle')?.textContent ?? el.textContent);
const titles = () => entries().map((el) => el.querySelector('.title').textContent);
const count = (type) => sent.filter((m) => m.type === type).length;
const changed = () => new Promise((resolve) => runtimeListener({ type: 'vault_changed' }, { id: 'pass-ext' }, resolve));
const LOGIN = (id) => `<form id="${id}"><h1>Sign in</h1><input type="email" name="email" autocomplete="username"><input type="password" name="password"><button>Sign in</button></form>`;

async function openFor(formId) {
  doc.body.innerHTML = LOGIN(formId);
  await tick(300);
  const email = doc.querySelector('[name=email]');
  await dispatchTrusted(email, new w.MouseEvent('mousedown', { bubbles: true, composed: true, button: 0 }));
  email.focus();
  await tick(30);
  assert.ok(doc.querySelector('pass-menu'), 'the suggestions');
  return email;
}

test('an open menu shows an edit made elsewhere at once, without closing or a loading row', async () => {
  const email = await openFor('a');
  assert.deepEqual(titles(), ['GitHub', 'GitHub work']);
  const finds = count('logins.find');

  // The login is renamed and its username changed in the desktop app; another one is added.
  items = [
    { id: 'gh', title: 'GitHub personal', username: 'octocat', has_totp: false, has_passkey: false },
    { id: 'work', title: 'GitHub work', username: 'alice@corp.example', has_totp: false, has_passkey: false },
    { id: 'new', title: 'GitHub bot', username: 'bot', has_totp: false, has_passkey: false },
  ];
  const menuHost = doc.querySelector('pass-menu');
  const answer = await changed();
  assert.equal(answer.ok, true);
  await tick(5);
  assert.equal(count('logins.find'), finds + 1, 'asked once');
  assert.equal(doc.querySelector('pass-menu'), menuHost, 'the same menu, still open');
  assert.deepEqual(titles(), ['GitHub personal', 'GitHub work', 'GitHub bot']);
  assert.ok(subtitles().some((s) => s.includes('octocat')), subtitles().join(' | '));
  assert.equal(doc.activeElement, email, 'the field keeps the focus');
  email.blur();
});

test('with no menu open nothing is asked: the next menu reads the vault anyway', async () => {
  doc.querySelectorAll('pass-menu').forEach((n) => n.remove());
  doc.body.innerHTML = '<p>Nothing to fill here</p>';
  await tick(300);
  const finds = count('logins.find');
  const answer = await changed();
  assert.equal(answer.ok, false, 'nothing to do');
  await tick(5);
  assert.equal(count('logins.find'), finds);
});
