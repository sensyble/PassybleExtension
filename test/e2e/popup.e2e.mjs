// End-to-end test of the popup against real tabs: real Chromium, the real extension, the mock agent and local pages.
// Opt-in like otp.e2e.mjs.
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
const PASSWORD = 'Demo-Pass-4711';

const agent = new MockAgent([]);
let server; let context; let dir; let base; let extId;

async function serviceWorker() {
  const live = context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));
  return live || context.waitForEvent('serviceworker', { timeout: 10_000 });
}

before(async () => {
  if (skip) return;
  server = await startServer(agent);
  base = `http://login.example.localhost:${server.address().port}`;
  dir = mkdtempSync(path.join(tmpdir(), 'pass-e2e-popup-'));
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
    locale: 'en-US',
    args: ['--lang=en-US', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  extId = new URL((await serviceWorker()).url()).host;
});

after(async () => {
  await context?.close();
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The popup's page in a tab of its own, for the browser tab `tabId` (what the toolbar button would open there). */
async function openPopup(tabId) {
  const popup = await context.newPage();
  await popup.addInitScript((id) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (q) => (q?.active && q?.currentWindow ? [await chrome.tabs.get(id)] : query(q));
  }, tabId);
  await popup.goto(`chrome-extension://${extId}/src/popup/popup.html`);
  return popup;
}

async function tabIdOf(page) {
  await page.bringToFront();
  const worker = await serviceWorker();
  return worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, page.url());
}

/** What an idle Manifest V3 worker goes through after 30 s. */
async function stopWorker(page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
  await sleep(300);
}

test('a form left unsaved is back after the popup closed and the worker was stopped; Discard ends it', { skip }, async () => {
  const page = await context.newPage();
  await page.goto(`${base}/signup`);
  const id = await tabIdOf(page);
  let popup = await openPopup(id);
  await popup.click('#add-login');
  await popup.fill('#ed-username', 'demo@example.com');
  await popup.fill('#ed-password', PASSWORD);
  await sleep(400);
  const stored = await popup.evaluate(async () => JSON.stringify([await chrome.storage.session.get(null), await chrome.storage.local.get(null)]));
  assert.match(stored, /passFormDraft/);
  assert.ok(!stored.includes(PASSWORD) && !stored.includes('demo@example.com'));
  await stopWorker(popup);
  await popup.close();

  const other = await context.newPage();
  await other.goto(`${base}/done`).catch(() => {});
  const elsewhere = await openPopup(await tabIdOf(other));
  await elsewhere.locator('#view-list').waitFor({ state: 'visible' });
  await sleep(500);
  assert.equal(await elsewhere.locator('#ed-password').count(), 0, 'not in another tab');
  await elsewhere.close();
  await other.close();

  popup = await openPopup(id);
  await popup.locator('#ed-password').waitFor({ state: 'visible' });
  assert.equal(await popup.inputValue('#ed-username'), 'demo@example.com');
  assert.equal(await popup.inputValue('#ed-password'), PASSWORD);
  await popup.keyboard.press('Escape');
  await popup.click('#discard-ok');
  await popup.locator('#view-list').waitFor({ state: 'visible' });
  await popup.close();

  popup = await openPopup(id);
  await popup.locator('#view-list').waitFor({ state: 'visible' });
  await sleep(500);
  assert.equal(await popup.locator('#ed-password').count(), 0);
  assert.ok(!(await popup.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)))).includes('passFormDraft'));
  await popup.close();
  await page.close();
});

/** The username and password in each frame of `page` that has a sign-in form, by the frame's site. */
async function filledFrames(page) {
  const out = {};
  for (const frame of page.frames()) {
    const got = await frame.evaluate(() => { const p = document.querySelector('#password'); return p ? [document.querySelector('#email').value, p.value] : null; });
    if (got) out[new URL(frame.url()).hostname] = got;
  }
  return out;
}

test('fill from the popup finds the sign-in form in an embedded frame of the login\'s site, and no other', { skip }, async () => {
  agent.reset();
  const { port } = server.address();
  const site = (host) => `http://${host}:${port}/s/skip/login`;
  const mine = 'sso.example.localhost';
  agent.items.splice(0, agent.items.length, { id: 'sso', title: 'Demo SSO', username: 'demo@example.com', password: PASSWORD, urls: [`http://${mine}`] });
  const fillOn = async (frames, top = 'www.example.localhost') => {
    const page = await context.newPage();
    try {
      await page.goto(`http://${top}:${port}/embed?${frames.map((f) => `f=${encodeURIComponent(f)}`).join('&')}`);
      await sleep(900);
      const id = await tabIdOf(page);
      const popup = await openPopup(id);
      await popup.locator('#list .item-main').first().waitFor({ state: 'visible' });
      await page.bringToFront(); // the toolbar's popup leaves its page on screen
      await popup.evaluate(() => document.querySelector('#list .item-main').click());
      await sleep(1500);
      const out = await filledFrames(page);
      await popup.close().catch(() => {});
      return out;
    } finally {
      await page.close();
    }
  };
  const done = ['demo@example.com', PASSWORD];
  const none = ['', ''];
  assert.deepEqual(await fillOn([site('login.other.localhost'), site(mine)]), { 'login.other.localhost': none, [mine]: done }, 'the other site\'s frame stays empty');
  for (const style of ['opacity:0', 'width:20px;height:20px', 'position:absolute;left:-3000px', 'visibility:hidden', 'transform:scale(.05)']) {
    assert.deepEqual(await fillOn([`${site(mine)}|${style}`]), { [mine]: none }, style);
  }
});

test('a change saved in the app is in the open popup at once; an open login says so and keeps what was typed', { skip }, async () => {
  agent.reset();
  const call = agent.call;
  const item = { id: 'live', title: 'Demo', username: 'before@example.com', password: PASSWORD, urls: [base], updated: 1 };
  agent.items.splice(0, agent.items.length, item);
  agent.call = function (method, p) {
    if (method === 'items.version') return { updated_at: item.updated };
    if (method === 'logins.get_for_edit') return { id: 'live', title: item.title, username: item.username, password: PASSWORD, notes: '', urls: [base], totp: null, has_passkey: false };
    return call.call(this, method, p);
  };
  const page = await context.newPage();
  try {
    await page.goto(`${base}/s/skip/login`);
    const popup = await openPopup(await tabIdOf(page));
    await popup.locator('#list li', { hasText: 'before@example.com' }).waitFor({ state: 'visible' });
    /** When `text` is painted, in ms after the app's notice reached the extension. */
    const shownAfter = async (text) => {
      const shown = popup.evaluate((t) => new Promise((done) => {
        const look = () => { if (document.body.innerText.includes(t)) requestAnimationFrame(() => done(Date.now())); else requestAnimationFrame(look); };
        look();
      }), text);
      const told = await (await serviceWorker()).evaluate(() => { const at = Date.now(); globalThis.e2eAppEvent({ event: 'vault_changed', data: {} }); return at; });
      return (await shown) - told;
    };
    const times = [];
    for (let i = 0; i < 10; i++) {
      item.username = `after${i}@example.com`;
      item.updated += 1;
      times.push(await shownAfter(item.username));
      await sleep(250);
    }
    times.sort((a, b) => a - b);
    console.log(`the app's notice to the redrawn popup: median ${times[5]} ms, longest ${times[9]} ms`);
    assert.ok(times[5] < 300, `${times}`);

    await popup.focus('#list li button[aria-haspopup="menu"]'); // on top of the row only while it has the focus
    await popup.keyboard.press('Enter');
    await popup.click('#row-edit');
    await popup.locator('#ed-username').waitFor({ state: 'visible' });
    await popup.fill('#ed-notes', 'typed here');
    item.username = 'elsewhere@example.com';
    item.updated += 1;
    assert.ok(await shownAfter('This item was changed meanwhile') < 1000);
    assert.equal(await popup.inputValue('#ed-notes'), 'typed here');
    assert.equal(await popup.inputValue('#ed-username'), 'after9@example.com');
    if (process.env.SHOTS) await popup.screenshot({ path: path.join(process.env.SHOTS, 'changed.png') });
    await popup.close();
  } finally {
    delete agent.call;
    await page.close();
    await sleep(500); // the badge asks once more for the page just closed: not a request of the next test
  }
});

test('on a tab that is no website the popup searches, lists and copies the whole vault at once; nothing is asked about a site', { skip }, async () => {
  agent.reset();
  const call = agent.call;
  agent.call = function (method, p) {
    switch (method) {
      case 'status': return { ...call.call(this, method, p), features: ['edit', 'logins.search', 'items.typed', 'cards', 'identities', 'notes.list', 'notes.create'] };
      case 'logins.search': return { items: [{ id: 'demo', title: 'Demo login', username: 'demo@example.com', domain: 'example.com' }], truncated: false };
      case 'items.list': return { items: (p.kinds.includes('card') ? [{ id: 'card', kind: 'card', title: 'Demo card', detail: '•••• 4242' }] : [{ id: 'wifi', kind: 'wifi', title: 'Demo network', detail: 'Home' }]) };
      case 'items.reveal': case 'logins.copy': return { copied: true };
      case 'notes.list': return { items: [{ id: 'note', title: 'Demo note' }] };
      default: return call.call(this, method, p);
    }
  };
  const page = await context.newPage(); // about:blank
  try {
    await page.bringToFront();
    // Its address is none the extension may read, so the active tab is asked for.
    const id = await (await serviceWorker()).evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
    const popup = await openPopup(id);
    await popup.locator('#search').waitFor({ state: 'visible' });
    assert.equal(await popup.locator('#search-vault').isVisible(), false);
    await popup.fill('#search', 'demo');
    for (const id of ['demo', 'card', 'note', 'wifi']) await popup.locator(`li[data-id="${id}"]`).waitFor({ state: 'visible' });
    await popup.click('li[data-id="demo"] .item-main');
    await popup.click('li[data-id="card"] .item-main');
    await sleep(400);
    assert.deepEqual(agent.calls.filter((c) => c.method === 'items.reveal').map((c) => c.params), [{ id: 'card', field: 'card.number', copy: true }]);
    assert.equal(agent.calls.filter((c) => c.method === 'logins.copy').length, 1);
    assert.deepEqual(agent.calls.filter((c) => ['logins.find', 'logins.similar', 'cards.list', 'identities.list'].includes(c.method)), []);
    await popup.click('#menu-btn');
    assert.equal(await popup.locator('#menu-scan').count(), 0, 'no page to scan');
    assert.equal(await popup.locator('#menu-note').count(), 1);
    await popup.close();
  } finally {
    delete agent.call;
    await page.close();
  }
});
