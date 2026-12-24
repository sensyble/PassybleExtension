// The background only ever deletes the popup's unsaved forms: with the tab, after 10 minutes, on sign-out, at browser start.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DRAFT_ALARM, DRAFT_TTL_MS, createDrafts } from '../src/shared/drafts.js';
import { fakeIndexedDb, sessionArea } from './helpers/session-area.js';
import { flush } from './helpers/popup.js';

const evt = () => {
  const fns = [];
  return { addListener: (f) => fns.push(f), removeListener: () => {}, fns, fire: async (...a) => { for (const f of fns) f(...a); await flush(); } };
};
const session = sessionArea();
const events = { removed: evt(), alarm: evt(), startup: evt(), message: evt() };
let drafts;

before(async () => {
  globalThis.indexedDB = fakeIndexedDb();
  globalThis.fetch = async () => { throw new Error('no network in tests'); };
  const area = () => ({ get: async () => ({}), set: async () => {}, remove: async () => {} });
  globalThis.chrome = {
    runtime: { id: 'pass-ext', getURL: (p) => `chrome-extension://pass-ext/${p}`, connectNative: () => { throw new Error('no app'); },
      onMessage: events.message, onConnect: evt(), onInstalled: evt(), onStartup: events.startup, sendMessage: async () => undefined },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: events.alarm },
    tabs: { onRemoved: events.removed, onActivated: evt(), onUpdated: evt(), query: async () => [], get: async () => null, sendMessage: async () => null },
    contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: evt() },
    commands: { onCommand: evt() },
    action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
    scripting: { executeScript: async () => [] },
    storage: { local: area(), sync: area(), session, onChanged: evt() },
  };
  await import('../src/background.js');
  drafts = createDrafts({ ext: globalThis.chrome });
});

beforeEach(async () => {
  await drafts.dropAll();
  for (const tab of [1, 2]) await drafts.save(tab, { kind: 'note', vault: 'browser', data: { values: { text: 'demo' } } });
});
const left = async () => [await drafts.peek(1), await drafts.peek(2)].map(Boolean);

test('a closed tab takes its form along, only its own', async () => {
  await events.removed.fire(1);
  assert.deepEqual(await left(), [false, true]);
});

test('10 minutes later the alarm deletes it', async () => {
  const name = Object.keys(session.data).find((k) => k.endsWith(':1'));
  session.data[name].at -= DRAFT_TTL_MS;
  await events.alarm.fire({ name: DRAFT_ALARM });
  assert.equal(name in session.data, false);
  assert.deepEqual(await left(), [false, true]);
});

test('browser start and sign-out delete all', async () => {
  await events.startup.fire();
  assert.deepEqual(await left(), [false, false]);
  await drafts.save(1, { kind: 'note', vault: 'browser', data: {} });
  const res = await new Promise((resolve) => { events.message.fns[0]({ type: 'account.sign-out' }, { id: 'pass-ext', url: 'chrome-extension://pass-ext/src/options/options.html' }, resolve); });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(await left(), [false, false]);
});
