import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRAFT_ALARM, DRAFT_TTL_MS, createDrafts } from '../src/shared/drafts.js';
import { sessionArea } from './helpers/session-area.js';

function setup() {
  const session = sessionArea({ other: 1 });
  const stored = new Map();
  const keys = { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, v); }, delete: async (k) => { stored.delete(k); }, clear: async () => { stored.clear(); } };
  const alarms = [];
  let time = 1_000_000;
  const make = () => createDrafts({ ext: { storage: { session }, alarms: { create: async (n, o) => { alarms.push([n, o.when]); } } }, keys, now: () => time });
  return { session, stored, alarms, make, drafts: make(), pass: (ms) => { time += ms; } };
}
const FORM = { kind: 'login', fresh: true, vault: 'app:v1', origin: 'https://example.com', data: { values: { password: 'Demo-Pass-4711' } } };

test('sealed in session storage, opened by another page of the extension', async () => {
  const s = setup();
  assert.equal(await s.drafts.save(5, FORM), true);
  assert.ok(!JSON.stringify(s.session.data).includes('Demo-Pass'));
  assert.deepEqual(await s.make().open(5), { kind: 'login', vault: 'app:v1', origin: 'https://example.com', data: FORM.data });
  assert.deepEqual(s.alarms, [[DRAFT_ALARM, 1_000_000 + DRAFT_TTL_MS]]);
  await assert.rejects(crypto.subtle.exportKey('raw', [...s.stored.values()][0]));
});

test('moved to another tab, vault or time, it does not open', async () => {
  const s = setup();
  await s.drafts.save(5, FORM);
  const [name] = Object.keys(s.session.data).filter((k) => k !== 'other');
  const d = s.session.data[name];
  for (const change of [{ vault: 'app:v2' }, { origin: '' }, { at: d.at - 1 }]) {
    await s.drafts.save(5, FORM);
    s.session.data[name] = { ...s.session.data[name], ...change };
    assert.equal(await s.drafts.open(5), null, JSON.stringify(change));
    assert.equal(name in s.session.data, false, 'and is gone');
  }
});

test('without its key it is dropped', async () => {
  const s = setup();
  await s.drafts.save(5, FORM);
  s.stored.clear();
  assert.equal(await s.drafts.open(5), null);
  assert.deepEqual(s.session.data, { other: 1 });
});

test('dropExpired takes only the old ones and comes back for the next', async () => {
  const s = setup();
  await s.drafts.save(5, FORM);
  s.pass(DRAFT_TTL_MS / 2);
  await s.drafts.save(6, FORM);
  s.pass(DRAFT_TTL_MS / 2);
  await s.drafts.dropExpired();
  assert.equal(await s.drafts.peek(5), null);
  assert.equal((await s.drafts.peek(6)).kind, 'login');
  assert.equal(s.stored.size, 1);
  assert.equal(s.alarms.at(-1)[1], 1_000_000 + DRAFT_TTL_MS * 1.5);
  await s.drafts.dropAll();
  assert.deepEqual(s.session.data, { other: 1 });
  assert.equal(s.stored.size, 0);
});

test('a save on its way does not outlive the drop after it', async () => {
  const s = setup();
  const saving = s.drafts.save(5, FORM);
  await s.drafts.drop(5);
  await saving;
  assert.deepEqual(s.session.data, { other: 1 });
  assert.equal(s.stored.size, 0);
});

test('too long, or a browser without the storage: no draft, no error', async () => {
  const s = setup();
  assert.equal(await s.drafts.save(5, { ...FORM, data: { text: 'x'.repeat(300_000) } }), false);
  const none = createDrafts({ ext: { storage: {} } });
  assert.equal(none.usable, false);
  assert.equal(await none.save(1, FORM), false);
  assert.equal(await none.open(1), null);
  await none.drop(1);
  await none.dropAll();
});
