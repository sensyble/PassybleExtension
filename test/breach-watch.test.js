// background/local/breach-watch.js with a stand-in vault, alarms, fetch and sleep: scheduling while unlocked,
// one request every 2 seconds, errors, notifications once and grouped, a lock stops a run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BREACH_ALARM, BREACH_GAP_MS, BREACH_MAX_PER_RUN, BREACH_PERIOD_MIN, RANGE_URL, breachNotice, createBreachWatch,
} from '../src/background/local/breach-watch.js';
import { t, tp } from '../src/shared/i18n.js';

function setup({ prefixes = ['AAAAA', 'BBBBB', 'CCCCC'], on = true, browser = true, body = () => 'X:0', notifyOk = true } = {}) {
  const calls = [];
  const alarms = new Map();
  const sleeps = [];
  const fetched = [];
  const notified = [];
  const vault = { locked: false, enabled: false, due: [...prefixes], found: [], notifiedIds: [] };
  const local = {
    info: async () => ({ hasVault: true, locked: vault.locked }),
    setBreachWatchEnabled: async (v) => { calls.push(['enabled', v]); vault.enabled = v; return { enabled: v }; },
    breachWatchPlan: async () => ({ checks: vault.due.length ? [{ prefix: vault.due[0], item_ids: ['x'] }] : [] }),
    breachWatchRecord: async (prefix, text) => {
      calls.push(['record', prefix]);
      vault.due.shift();
      if (text.includes('HIT')) vault.found.push({ item_id: `id-${prefix}`, title: `Login ${prefix}` });
      return { new_alerts: 0 };
    },
    breachWatchRecordError: async (prefix) => { calls.push(['error', prefix]); return {}; },
    breachWatchAlerts: async () => ({ alerts: vault.found.filter((a) => !vault.notifiedIds.includes(a.item_id)) }),
    breachWatchMarkNotified: async (ids) => { vault.notifiedIds.push(...ids); return {}; },
    breachWatchFound: async () => ({ found: vault.found }),
  };
  const watch = createBreachWatch({
    local,
    alarms: { create: async (name, o) => { alarms.set(name, o); }, clear: async (name) => alarms.delete(name) },
    enabled: async () => on,
    browserMode: async () => browser,
    notify: async (alerts) => { notified.push(alerts); return notifyOk; },
    fetch: async (url, init) => {
      fetched.push([url, init]);
      const text = body(url);
      if (text === null) throw new TypeError('offline');
      return { ok: text !== 'FAIL', text: async () => text };
    },
    now: () => 1_800_000_000_000,
    sleep: async (ms) => { sleeps.push(ms); },
    log: { warn: () => {} },
  });
  return { watch, vault, calls, alarms, sleeps, fetched, notified };
}

test('an unlock with the setting on sets a 6-hour alarm; a lock clears it; off or app mode: none', async () => {
  const s = setup();
  await s.watch.onLockState(false);
  assert.deepEqual(s.alarms.get(BREACH_ALARM), { delayInMinutes: 1, periodInMinutes: BREACH_PERIOD_MIN });
  assert.equal(BREACH_PERIOD_MIN, 360);
  await s.watch.onLockState(true);
  assert.equal(s.alarms.has(BREACH_ALARM), false);

  const off = setup({ on: false });
  await off.watch.onLockState(false);
  assert.equal(off.alarms.size, 0);
  const app = setup({ browser: false });
  await app.watch.onLockState(false);
  assert.equal(app.alarms.size, 0);
  await app.watch.onSetting(true);
  assert.deepEqual(app.calls, [], 'app mode: the Passyble app checks its own vault');
});

test('a run: one prefix per request with Add-Padding, 2 seconds apart, every answer recorded; other alarms are ignored', async () => {
  const s = setup();
  assert.equal(s.watch.onAlarm({ name: 'something-else' }), null);
  const res = await s.watch.onAlarm({ name: BREACH_ALARM });
  assert.deepEqual(res, { checked: 3, notified: 0 });
  assert.deepEqual(s.fetched.map(([u]) => u), [`${RANGE_URL}AAAAA`, `${RANGE_URL}BBBBB`, `${RANGE_URL}CCCCC`]);
  for (const [, init] of s.fetched) {
    assert.equal(init.headers['Add-Padding'], 'true');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
  }
  assert.deepEqual(s.sleeps, [BREACH_GAP_MS, BREACH_GAP_MS], 'no wait before the first');
  assert.equal(BREACH_GAP_MS, 2000);
  assert.deepEqual(s.calls[0], ['enabled', true], 'the vault\'s switch follows the setting');
  assert.deepEqual(s.calls.slice(1).map((c) => c[0]), ['record', 'record', 'record']);
});

test('a failed request is recorded as an error and ends the run; a bad prefix is never sent', async () => {
  const s = setup({ body: (url) => (url.endsWith('BBBBB') ? null : 'X:0') });
  const res = await s.watch.run();
  assert.equal(res.checked, 1);
  assert.deepEqual(s.calls.slice(1), [['record', 'AAAAA'], ['error', 'BBBBB']]);

  const http = setup({ body: () => 'FAIL' });
  await http.watch.run();
  assert.deepEqual(http.calls.slice(1), [['error', 'AAAAA']]);

  const bad = setup({ prefixes: ['abc'] });
  await bad.watch.run();
  assert.deepEqual(bad.fetched, []);
});

test('at most 300 requests a run', async () => {
  const many = Array.from({ length: BREACH_MAX_PER_RUN + 20 }, (_, i) => i.toString(16).toUpperCase().padStart(5, '0'));
  const s = setup({ prefixes: many });
  const res = await s.watch.run();
  assert.equal(res.checked, BREACH_MAX_PER_RUN);
  assert.equal(s.vault.due.length, 20);
});

test('found passwords notify once (marked only when shown); the popup gets their ids', async () => {
  const s = setup({ body: (url) => (url.endsWith('AAAAA') ? 'HIT:5' : 'X:0') });
  const res = await s.watch.run();
  assert.deepEqual(res, { checked: 3, notified: 1 });
  assert.deepEqual(s.notified, [[{ item_id: 'id-AAAAA', title: 'Login AAAAA' }]]);
  assert.deepEqual(await s.watch.found(), ['id-AAAAA']);
  s.vault.due.push('DDDDD');
  await s.watch.run();
  assert.equal(s.notified.length, 1, 'not again');

  const denied = setup({ body: () => 'HIT:1', notifyOk: false });
  await denied.watch.run();
  assert.deepEqual(denied.vault.notifiedIds, [], 'not shown (no permission): still pending');
});

test('a lock or the setting turned off ends a run in progress; locked or off: nothing runs', async () => {
  let s;
  s = setup({ body: () => { s.watch.onLockState(true); return 'X:0'; } });
  const out = await s.watch.run();
  assert.deepEqual(out, { checked: 0, notified: 0 }, 'the answer that came after the lock is dropped');
  assert.equal(s.fetched.length, 1);
  assert.ok(!s.calls.some((c) => c[0] === 'record'));

  const locked = setup();
  locked.vault.locked = true;
  assert.deepEqual(await locked.watch.run(), { checked: 0, notified: 0 });
  assert.deepEqual(locked.fetched, []);
  assert.deepEqual(await locked.watch.found(), []);

  const off = setup();
  await off.watch.onSetting(false);
  assert.deepEqual(off.calls, [['enabled', false]]);
  assert.equal(off.alarms.size, 0);
  await off.watch.onSetting(true);
  assert.deepEqual(off.calls.at(-1), ['enabled', true]);
  assert.ok(off.alarms.has(BREACH_ALARM));
});

test('the notification texts: one login by its title, several grouped', () => {
  assert.deepEqual(breachNotice([{ item_id: 'a', title: 'GitHub' }], { t, tp }), {
    title: 'A saved password was found in a data breach',
    message: 'The password for GitHub appeared in a data breach. Change it soon.',
  });
  assert.equal(breachNotice([{ item_id: 'a', title: 'A' }, { item_id: 'b', title: 'B' }], { t, tp }).message,
    'The passwords of 2 logins appeared in a data breach. Change them soon.');
});
