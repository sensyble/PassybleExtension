// End-to-end test of what is offered to save: single page applications, sign-ins and sign-ups in steps, frames, shadow
// roots, wrong passwords and generated passwords that are never sent, with real Chromium, the real extension, the mock
// agent and the pages of capture-pages.mjs. Opt-in like otp.e2e.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAgent } from './mock-agent.mjs';
import { startServer } from './pages.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(here, '..', '..');

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_DIR) return createRequire(path.join(process.env.PLAYWRIGHT_DIR, 'x.js'))('./index.js');
  try { return await import('playwright'); } catch { return null; }
}

const pw = await loadPlaywright();
const skip = pw ? false : 'playwright is not installed (see the header of otp.e2e.mjs)';
const GENERATED = 'Generated-Password-1234';
const ALICE = 'alice@example.com';
const TYPED = 'Demo-typed-pass-77';

const agent = new MockAgent([]);
agent.checksSaves = true;
let server; let context; let dir; let base; let sites = 0;

before(async () => {
  if (skip) return;
  server = await startServer(agent);
  dir = mkdtempSync(path.join(tmpdir(), 'pass-e2e-capture-'));
  const extDir = path.join(dir, 'ext');
  for (const p of ['manifest.json', '_locales', 'src', 'icons']) cpSync(path.join(extRoot, p), path.join(extDir, p), { recursive: true });
  writeFileSync(path.join(extDir, 'src', 'e2e-native-stub.js'),
    readFileSync(path.join(here, 'native-stub.js'), 'utf8').replaceAll('__AGENT_URL__', `http://127.0.0.1:${server.address().port}/__agent`));
  writeFileSync(path.join(extDir, 'src', 'e2e-sw.js'), "import './e2e-native-stub.js';\nimport './background.js';\n");
  const manifest = JSON.parse(readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  manifest.background.service_worker = 'src/e2e-sw.js';
  writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  context = await pw.chromium.launchPersistentContext(path.join(dir, 'profile'), {
    channel: 'chromium',
    headless: !process.env.HEADED,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  if (!context.serviceWorkers().length) await context.waitForEvent('serviceworker', { timeout: 10_000 });
});

after(async () => {
  await context?.close();
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 5000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}; agent calls: ${agent.calls.map((c) => c.method).join(', ')}`);
}

const callsOf = (method) => agent.calls.filter((c) => c.method === method).map((c) => c.params);
const bannerOn = (page) => page.evaluate(() => !!document.querySelector('pass-banner')).catch(() => false);
const calm = (page) => page.waitForTimeout(500); // the content script starts when the document is idle

async function open(name, fn, { items = [] } = {}) {
  agent.reset();
  agent.locked = false;
  base = `http://site${++sites}.example.localhost:${server.address().port}`; // usernames of a sign-up are kept per site
  agent.items.splice(0, agent.items.length, ...items.map((it) => ({ ...it, urls: [base] })));
  const page = await context.newPage();
  try {
    await page.goto(`${base}/cap/${name}`);
    await calm(page);
    await fn(page);
  } finally {
    await page.close();
  }
}

/** Types with real keys, as a user does. */
async function type(page, selector, text, { byKey = false } = {}) {
  if (byKey) await page.locator(selector).focus(); // a menu covers it
  else await page.locator(selector).click();
  await page.keyboard.press('Escape'); // a menu that opened on its own
  await page.keyboard.type(text);
}

const press = async (page, selector) => page.locator(selector).click();

/** The banner is up, for this login. */
async function offered(page, { username = ALICE, password = TYPED, kind }, options = {}) {
  await waitFor(() => bannerOn(page), { what: 'the save banner', ...options });
  const asked = callsOf('logins.save_check').at(-1);
  assert.deepEqual({ username: asked.username, password: asked.password }, { username, password });
  if (kind) assert.equal(asked.kind, kind);
}

async function notOffered(page, ms = 2500) {
  await sleep(ms);
  assert.equal(await bannerOn(page), false, 'no banner');
}

const signIn = (go = '#go') => async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#pw', TYPED);
  await press(page, go);
};

test('a sign-in without a form: controlled inputs and an icon button', { skip }, () => open('react', async (page) => {
  await signIn()(page);
  await offered(page, { kind: 'login' });
}));

test('a clickable div, with the fields made anew while the request runs', { skip }, () => open('vue', async (page) => {
  await signIn()(page);
  await sleep(700);
  assert.equal(await bannerOn(page), false, 'not while the form is still there');
  await offered(page, {});
}));

test('identifier first in one document', { skip }, () => open('idfirst', async (page) => {
  await type(page, '#email', ALICE);
  await press(page, '#go');
  await type(page, '#pw', TYPED);
  await press(page, '#go2');
  await offered(page, {});
}));

test('identifier first over two pages', { skip }, () => open('id-page1', async (page) => {
  await type(page, '#email', ALICE);
  await press(page, '#go');
  await page.waitForURL('**/id-page2');
  await calm(page);
  await type(page, '#pw', TYPED);
  await press(page, '#go');
  await page.waitForURL('**/home');
  await offered(page, {});
}));

test('sign-up in three steps: address, code, password', { skip }, () => open('signup3', async (page) => {
  await type(page, '#email', ALICE);
  await press(page, '#go');
  await type(page, '#code', '123456');
  await press(page, '#go');
  await type(page, '#npw', TYPED);
  await press(page, '#go');
  await offered(page, { kind: 'signup' });
}));

test('sign-up: password, then profile; the banner outlives the page\'s whole body', { skip }, () => open('pw-profile', async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#npw', TYPED);
  await press(page, '#go');
  await offered(page, { kind: 'signup' });
  await page.evaluate(() => { const b = document.createElement('body'); b.innerHTML = '<h1>Next</h1>'; document.body.replaceWith(b); });
  await sleep(1200);
  assert.equal(await bannerOn(page), true, 'still there');
}));

test('the password first, then the address: offered with it', { skip }, () => open('pw-email', async (page) => {
  await type(page, '#npw', TYPED);
  await press(page, '#go');
  await offered(page, { username: '' });
  await type(page, '#email', ALICE);
  await press(page, '#go');
  await waitFor(() => callsOf('logins.save_check').at(-1).username === ALICE, { what: 'the address' });
  await offered(page, {});
}));

test('password and confirmation on steps of their own: one login, asked once', { skip }, () => open('confirm', async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#npw', TYPED);
  await press(page, '#go');
  await offered(page, {});
  await type(page, '#again', TYPED);
  await press(page, '#go');
  await sleep(1500);
  await offered(page, {});
}));

test('a sign-in in a frame, which is taken away', { skip }, () => open('frame', async (page) => {
  const frame = page.frameLocator('#login');
  await frame.locator('#email').click();
  await page.keyboard.type(ALICE);
  await frame.locator('#pw').click();
  await page.keyboard.type(TYPED);
  await frame.locator('#go').click();
  await offered(page, {}, { timeout: 9000 });
}));

test('a sign-in in steps in a frame that stays', { skip }, () => open('frame-stays', async (page) => {
  const frame = page.frameLocator('#login');
  await frame.locator('#email').click();
  await page.keyboard.type(ALICE);
  await frame.locator('#go').click();
  await frame.locator('#pw').click();
  await page.keyboard.type(TYPED);
  await frame.locator('#go2').click();
  await offered(page, {}, { timeout: 9000 });
}));

test('a sign-in in a shadow root', { skip }, () => open('shadow', async (page) => {
  await signIn()(page);
  await offered(page, {});
}));

test('an answer after 20 s', { skip }, () => open('slow', async (page) => {
  await signIn()(page);
  await notOffered(page, 14_000);
  await offered(page, {}, { timeout: 12_000 });
}));

test('a wrong password: nothing on that form, nothing on the next page', { skip }, () => open('wrong', async (page) => {
  await signIn()(page);
  await notOffered(page);
  await press(page, '#forgot');
  await page.waitForURL('**/forgot');
  await notOffered(page);
}));

test('a wrong password with a page for every try', { skip }, () => open('wrong-page', async (page) => {
  await signIn()(page);
  await notOffered(page);
  await press(page, '#forgot');
  await page.waitForURL('**/forgot');
  await notOffered(page);
}));

test('a wrong password, then the right one', { skip }, () => open('wrong', async (page) => {
  await signIn()(page);
  await page.waitForSelector('.error');
  await sleep(300);
  await page.route('**/cap-api/**', (route) => route.fulfill({ status: 200, body: '{}' }));
  await type(page, '#pw', 'Demo-right-pass-78');
  await page.evaluate(() => { const f = document.querySelector('#f'); f.addEventListener('submit', () => setTimeout(() => { document.querySelector('#app').innerHTML = '<h1>Welcome back</h1>'; }, 900)); });
  await press(page, '#go');
  await offered(page, { password: 'Demo-right-pass-78' });
}));

for (const [what, sel] of [['closed', '#x'], ['cancelled', '#cancel'], ['left by a link', '#home']]) {
  test(`half a password typed, then ${what}: nothing`, { skip }, () => open('abandon', async (page) => {
    await type(page, '#email', ALICE);
    await type(page, '#pw', 'Demo-ha');
    await press(page, sel);
    await notOffered(page);
  }));
}

test('the page empties the field and keeps the form', { skip }, () => open('empties', async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#npw', TYPED);
  await press(page, '#go');
  await offered(page, { kind: 'signup' });
}));

test('change password: the form stays, emptied; the new password is offered for the one login', { skip }, () => open('change', async (page) => {
  await type(page, '#old', 'Demo-old-pass-1');
  await type(page, '#npw', TYPED, { byKey: true });
  await type(page, '#npw2', TYPED, { byKey: true });
  await press(page, '#go');
  await offered(page, { username: '', kind: 'change' });
  assert.equal(agent.items[0].password, 'Demo-old-pass-1', 'nothing changed yet');
}, { items: [{ id: 'l1', title: 'Demo', username: ALICE, password: 'Demo-old-pass-1' }] }));

test('another tab of a "Sign in / Sign up" component: nothing', { skip }, () => open('tabs', async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#pw', 'Demo-ha');
  await press(page, '#up');
  await notOffered(page);
}));

test('a form a script sends', { skip }, () => open('script', async (page) => {
  await signIn()(page);
  await page.waitForURL('**/home');
  await offered(page, {});
}));

test('a button that acts as the mouse goes down', { skip }, () => open('press', async (page) => {
  await signIn()(page);
  await offered(page, {});
}));

test('a password made visible with "Show" stays a password', { skip }, () => open('toggle', async (page) => {
  await type(page, '#email', ALICE);
  await type(page, '#pw', TYPED);
  await press(page, '#eye');
  await sleep(600);
  await press(page, '#go');
  await offered(page, {});
}));

test('two forms and a button outside of them; the next page has another sign-in form', { skip }, () => open('two', async (page) => {
  await signIn('#goa')(page);
  await page.waitForURL('**/header');
  await offered(page, {});
}));

/** Generates with the first entry of the menu that opened on its own. */
async function generate(page, field = '#npw') {
  await page.locator(field).click();
  await waitFor(() => page.evaluate(() => !!document.querySelector('pass-menu')), { what: 'the generator menu' });
  await sleep(700); // a pick counts once the menu was visible for a moment
  await page.keyboard.press('Enter');
  await waitFor(async () => (await page.inputValue(field)) === GENERATED, { what: 'the fill' });
}

test('generated from the menu and never sent: saved at once', { skip }, () => open('generate', async (page) => {
  await type(page, '#email', ALICE);
  await generate(page);
  await waitFor(() => agent.items.length, { what: 'the login' });
  assert.deepEqual([agent.items.length, agent.items[0].username, agent.items[0].password], [1, ALICE, GENERATED]);
}));

test('generated on the first step, the address on the next: one login with both', { skip }, () => open('generate-first', async (page) => {
  await generate(page);
  await press(page, '#go');
  await type(page, '#email', ALICE);
  await press(page, '#go');
  await waitFor(() => agent.items[0]?.username === ALICE, { what: 'the address' });
  assert.deepEqual([agent.items.length, agent.items[0].password], [1, GENERATED]);
}));

/** Clicks a button of the banner: its closed shadow root is reached through CDP's pierced DOM. */
async function clickInBanner(page, text) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const kids = (n) => [...(n.children || []), ...(n.shadowRoots || [])];
    const find = (n, is) => (is(n) ? n : kids(n).reduce((found, k) => found || find(k, is), null));
    const textOf = (n) => (n.nodeType === 3 ? n.nodeValue : kids(n).map(textOf).join(''));
    const banner = find(root, (n) => n.localName === 'pass-banner');
    const button = find(banner, (n) => n.localName === 'button' && textOf(n).trim() === text);
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId: button.nodeId });
    const [x, y, , , x2, y2] = model.border;
    await page.mouse.click((x + x2) / 2, (y + y2) / 2);
  } finally {
    await cdp.detach();
  }
}

const OLD_LOGIN = { items: [{ id: 'l1', title: 'Demo', username: ALICE, password: 'Demo-old-pass-1' }] };
const oldPassword = () => agent.items.find((it) => it.id === 'l1').password;
for (const [what, go, name, asks] of [
  ['sent and accepted behind a spinner: only the banner\'s Update changes the login', '#go', 'change-dialog?ok', true],
  ['refused behind a spinner: the login stays as it was', '#go', 'change-dialog'],
  ['discarded: the login stays as it was', '#no', 'change-dialog?ok'],
]) {
  test(`a generated password in a change, ${what}`, { skip }, () => open(name, async (page) => {
    await generate(page);
    await type(page, '#old', 'Demo-old-pass-1', { byKey: true });
    await press(page, go);
    if (asks) await waitFor(() => bannerOn(page), { timeout: 9000, what: 'the banner' });
    else await sleep(6000);
    assert.equal(await bannerOn(page), !!asks);
    assert.equal(oldPassword(), 'Demo-old-pass-1');
    assert.ok(agent.items.some((it) => it.password === GENERATED), 'the generated password is kept');
    if (!asks) return;
    await sleep(700); // a click counts once the banner has been on screen for a moment
    await clickInBanner(page, 'Update');
    await waitFor(() => oldPassword() === GENERATED, { what: 'the update' });
    await waitFor(() => agent.items.length === 1, { what: 'the draft to go' });
  }, OLD_LOGIN));
}
