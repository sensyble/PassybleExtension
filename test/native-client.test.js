import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksPerson, NativeClient, HOST_NAME } from '../src/background/native-client.js';
import { PassError } from '../src/shared/errors.js';

function event() {
  const fns = new Set();
  return { addListener: (f) => fns.add(f), removeListener: (f) => fns.delete(f), fire: (...a) => [...fns].forEach((f) => f(...a)), get size() { return fns.size; } };
}

function fakePort() {
  return {
    sent: [],
    onMessage: event(),
    onDisconnect: event(),
    closed: false,
    postMessage(m) { if (this.closed) throw new Error('Attempting to use a disconnected port object'); this.sent.push(m); },
    disconnect() { this.closed = true; },
    reply(msg) { this.onMessage.fire(msg); },
  };
}

function fakeTimers() {
  let next = 1;
  const timers = new Map();
  return {
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    fireAll: () => { const all = [...timers.values()]; timers.clear(); all.forEach((t) => t.fn()); },
    get count() { return timers.size; },
  };
}

function setup() {
  const ports = [];
  const names = [];
  const timers = fakeTimers();
  const client = new NativeClient({
    connect: (name) => { names.push(name); const p = fakePort(); ports.push(p); return p; },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  return { client, ports, names, timers };
}

test('connects lazily to com.sensyble.pass and sends the request envelope', async () => {
  const { client, ports, names } = setup();
  assert.equal(client.connected, false);
  const p = client.request('logins.find', { url: 'https://github.com/login' });
  assert.deepEqual(names, [HOST_NAME]);
  assert.equal(HOST_NAME, 'com.sensyble.pass');
  assert.deepEqual(ports[0].sent, [{ id: 1, method: 'logins.find', params: { url: 'https://github.com/login' } }]);
  ports[0].reply({ id: 1, result: { items: [], pending_otp: null } });
  assert.deepEqual(await p, { items: [], pending_otp: null });
});

test('matches out-of-order responses by id and reuses the port', async () => {
  const { client, ports } = setup();
  const a = client.request('status');
  const b = client.request('generate', { length: 20 });
  const c = client.request('totp.get', { url: 'https://x.test' });
  assert.equal(ports.length, 1);
  assert.deepEqual(ports[0].sent.map((m) => m.id), [1, 2, 3]);
  ports[0].reply({ id: 3, result: { code: '123456' } });
  ports[0].reply({ id: 1, result: { locked: false, version: '0.1.0' } });
  ports[0].reply({ id: '2', result: { password: 'pw' } }); // string ids tolerated
  assert.deepEqual(await a, { locked: false, version: '0.1.0' });
  assert.deepEqual(await b, { password: 'pw' });
  assert.deepEqual(await c, { code: '123456' });
  assert.equal(client.pendingCount, 0);
});

test('error responses reject with a PassError carrying the protocol code', async () => {
  const { client, ports } = setup();
  const p = client.request('logins.fill', { url: 'https://a.test', id: 'x' });
  ports[0].reply({ id: 1, error: { code: 'url_mismatch', message: 'Item does not match' } });
  await assert.rejects(p, (err) => err instanceof PassError && err.code === 'url_mismatch' && err.message === 'Item does not match');
});

test('a result-less success resolves to an empty object', async () => {
  const { client, ports } = setup();
  const p = client.request('totp.popup', { url: 'https://a.test', id: '1' });
  ports[0].reply({ id: 1 });
  assert.deepEqual(await p, {});
});

test('unsolicited events go to listeners; replies for unknown ids are ignored', () => {
  const { client, ports } = setup();
  client.request('status');
  const seen = [];
  const off = client.on('lock_state', (d) => seen.push(d));
  ports[0].reply({ event: 'lock_state', data: { locked: true } });
  ports[0].reply({ event: 'something_else', data: {} });
  ports[0].reply({ id: 999, result: {} });
  ports[0].reply(null);
  off();
  ports[0].reply({ event: 'lock_state', data: { locked: false } });
  assert.deepEqual(seen, [{ locked: true }]);
  assert.equal(client.pendingCount, 1);
});

test('disconnect rejects everything pending with agent_unavailable and reconnects lazily', async () => {
  const { client, ports, names } = setup();
  const disconnects = [];
  client.on('disconnect', (d) => disconnects.push(d));
  const a = client.request('status');
  const b = client.request('unlock');
  ports[0].onDisconnect.fire({ error: { message: 'Native host has exited.' } });
  await assert.rejects(a, (e) => e.code === 'agent_unavailable' && /exited/.test(e.message));
  await assert.rejects(b, (e) => e.code === 'agent_unavailable');
  assert.equal(client.connected, false);
  assert.deepEqual(disconnects, [{ reason: 'Native host has exited.' }]);

  const c = client.request('status');
  assert.equal(names.length, 2);
  assert.equal(ports[1].sent[0].method, 'status');
  ports[1].reply({ id: ports[1].sent[0].id, result: { locked: true } });
  assert.deepEqual(await c, { locked: true });
});

test('a request lost with its port is marked portClosed; the host\'s own "not running" answer is not', async () => {
  const { client, ports } = setup();
  const answered = client.request('status');
  ports[0].reply({ id: 1, error: { code: 'agent_unavailable', message: 'The Passyble desktop app is not running' } });
  await assert.rejects(answered, (e) => e.code === 'agent_unavailable' && e.portClosed === undefined);
  const lost = client.request('logins.find', { url: 'https://a.test' });
  ports[0].onDisconnect.fire({ error: { message: 'Native host has exited.' } });
  await assert.rejects(lost, (e) => e.code === 'agent_unavailable' && e.portClosed === true);
  // The port died before the message went out (postMessage throws), and an explicit disconnect().
  client.request('status').catch(() => {});
  ports[1].closed = true;
  await assert.rejects(client.request('status'), (e) => e.portClosed === true);
  const pending = client.request('status');
  client.disconnect();
  await assert.rejects(pending, (e) => e.portClosed === true);
  // Not even a port: nothing was lost with one.
  const none = new NativeClient({ connect: () => { throw new Error('nativeMessaging permission missing'); } });
  await assert.rejects(none.request('status'), (e) => e.code === 'agent_unavailable' && e.portClosed === undefined);
});

test('a disconnect of a stale port does not affect the current one', async () => {
  const { client, ports } = setup();
  client.request('status').catch(() => {});
  ports[0].onDisconnect.fire({});
  const p = client.request('status');
  ports[0].onDisconnect.fire({}); // late event from the old port
  assert.equal(client.connected, true);
  ports[1].reply({ id: ports[1].sent[0].id, result: { ok: 1 } });
  assert.deepEqual(await p, { ok: 1 });
});

test('host-not-found surfaces as agent_unavailable via runtime.lastError', async () => {
  const port = fakePort();
  const client = new NativeClient({ connect: () => port, lastError: () => ({ message: 'Specified native messaging host not found.' }) });
  const p = client.request('status');
  port.onDisconnect.fire(undefined);
  await assert.rejects(p, (e) => e.code === 'agent_unavailable' && /not found/.test(e.message));
});

test('connect throwing rejects with agent_unavailable', async () => {
  const client = new NativeClient({ connect: () => { throw new Error('nativeMessaging permission missing'); } });
  await assert.rejects(client.request('status'), (e) => e.code === 'agent_unavailable' && /permission/.test(e.message));
});

test('postMessage failure rejects and drops the port', async () => {
  const { client, ports } = setup();
  client.request('status').catch(() => {});
  ports[0].closed = true;
  await assert.rejects(client.request('status'), (e) => e.code === 'agent_unavailable');
  assert.equal(client.connected, false);
});

test('timeouts reject with timeout (not agent_unavailable) and late replies are ignored', async () => {
  const { client, ports, timers } = setup();
  const p = client.request('status');
  assert.equal(timers.count, 1);
  timers.fireAll();
  await assert.rejects(p, (e) => e.code === 'timeout' && /in time/.test(e.message));
  assert.equal(client.connected, true, 'a timeout keeps the port: Passyble is running');
  ports[0].reply({ id: 1, result: {} });
  assert.equal(client.pendingCount, 0);
});

test('methods that can wait for Windows Hello or a confirmation get long timeouts', () => {
  const { client, timers } = setup();
  const seen = [];
  const st = timers.setTimeout;
  client._setTimeout = (fn, ms) => { seen.push(ms); return st(fn, ms); };
  const long = { 'logins.fill': 3, 'logins.fill_cross': 3, 'logins.copy': 3, 'totp.get': 3, 'totp.popup': 3, 'cards.fill': 3, 'server.pair': 10, unlock: 10 };
  for (const method of Object.keys(long)) client.request(method).catch(() => {});
  client.request('status').catch(() => {});
  assert.deepEqual(seen, [...Object.values(long).map((min) => min * 60_000), 30_000]);
  timers.fireAll();
});

test('settling a request clears its timer', async () => {
  const { client, ports, timers } = setup();
  const p = client.request('status');
  ports[0].reply({ id: 1, result: {} });
  await p;
  assert.equal(timers.count, 0);
});

test('explicit disconnect() closes the port and rejects pending', async () => {
  const { client, ports } = setup();
  const p = client.request('status');
  client.disconnect();
  assert.equal(ports[0].closed, true);
  await assert.rejects(p, (e) => e.code === 'agent_unavailable');
});

// The probe's timers by hand: `after(ms)` runs what is due within that time.
function probeClock() {
  let at = 0;
  let next = 1;
  const timers = new Map();
  return {
    now: () => at,
    probe: { setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, due: at + ms }); return id; }, clearTimeout: (id) => timers.delete(id) },
    after(ms) {
      const end = at + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        at = due[1].due;
        timers.delete(due[0]);
        due[1].fn();
      }
      at = end;
    },
    get count() { return timers.size; },
  };
}

function watched() {
  const ports = [];
  const clock = probeClock();
  const timers = fakeTimers();
  const client = new NativeClient({ connect: () => { const p = fakePort(); ports.push(p); return p; },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, probe: clock.probe, now: clock.now });
  return { client, ports, clock };
}
const frozen = (e) => e.code === 'agent_unavailable' && e.reason === 'app_frozen' && e.portClosed === undefined;

test('an app that stops answering ends even a minutes-long wait within seconds, with its own reason', async () => {
  const { client, ports, clock } = watched();
  const first = client.request('status');
  ports[0].reply({ id: 1, result: { locked: true } });
  await first;
  assert.equal(clock.count, 0, 'nothing waits: nothing is asked');
  const hello = client.request('unlock.hello');
  const other = client.request('logins.find', { url: 'https://a.test' });
  clock.after(4000);
  assert.deepEqual(ports[0].sent.at(-1).method, 'status', 'asked whether it still answers');
  clock.after(5000);
  assert.equal(client.pendingCount, 2, 'not given up yet');
  clock.after(1000);
  await assert.rejects(hello, frozen);
  await assert.rejects(other, frozen);
  assert.equal(client.pendingCount, 0);
  assert.equal(clock.count, 0);
  // It answers again (or was opened again on the same port): the next request works.
  const again = client.request('status');
  ports[0].reply({ id: ports[0].sent.at(-1).id, result: { locked: false } });
  assert.deepEqual(await again, { locked: false });
});

test('a prompt the user has not answered yet is no freeze while the app answers status', async () => {
  const { client, ports, clock } = watched();
  const hello = client.request('unlock.hello');
  for (let i = 0; i < 12; i++) {
    clock.after(4000);
    const asked = ports[0].sent.at(-1);
    assert.equal(asked.method, 'status');
    ports[0].reply({ id: asked.id, result: { locked: true } });
    clock.after(6000);
  }
  assert.equal(client.pendingCount, 1, 'still waiting for the person');
  ports[0].reply({ id: 1, result: { locked: false } });
  assert.deepEqual(await hello, { locked: false });
});

test('an app that is only starting gets the time the host needs, and a computer that slept starts the count again', async () => {
  const { client, ports, clock } = watched();
  const cold = client.request('status');
  clock.after(20_000);
  assert.equal(client.pendingCount, 1, 'the host may still be starting the app');
  ports[0].reply({ id: 1, result: { locked: true } });
  assert.deepEqual(await cold, { locked: true });

  const ports2 = [];
  let at = 0;
  const due = [];
  const client2 = new NativeClient({ connect: () => { const p = fakePort(); ports2.push(p); return p; }, now: () => at,
    probe: { setTimeout: (fn) => { due.push(fn); return due.length; }, clearTimeout: () => {} } });
  const p = client2.request('status', {}, { timeoutMs: 3_600_000 });
  due.shift()();            // the probe goes out
  at += 3 * 3_600_000;      // the lid was closed for three hours
  due.shift()();
  assert.equal(client2.pendingCount, 1, 'asked again instead of called frozen');
  assert.equal(ports2[0].sent.length, 3);
  ports2[0].reply({ id: 1, result: {} });
  await p;
});

test('the app answers but says its windows hang: a waiting unlock ends at once with its own reason, the rest goes on', async () => {
  const { client, ports, clock } = watched();
  const hello = client.request('unlock.hello');
  const passkey = client.request('passkey.create');
  clock.after(4000);
  const asked = ports[0].sent.at(-1);
  assert.equal(asked.method, 'status');
  ports[0].reply({ id: asked.id, result: { locked: true, ui_stuck: true } });
  await assert.rejects(hello, (e) => e.code === 'agent_unavailable' && e.reason === 'app_stuck');
  assert.equal(client.pendingCount, 1, 'only the unlock: a passkey may be on its way already');
  ports[0].reply({ id: 2, result: { ok: 1 } });
  await passkey;
  assert.equal(clock.count, 0);
});

test('the app says its windows hang: a card or another site\'s login it would ask about ends within seconds too', async () => {
  const { client, ports, clock } = watched();
  const waiting = [client.request('cards.fill', { purpose: 'copy' }), client.request('logins.fill_cross')];
  clock.after(4000);
  ports[0].reply({ id: ports[0].sent.at(-1).id, result: { locked: false, ui_stuck: true } });
  for (const p of waiting) await assert.rejects(p, (e) => e.reason === 'app_stuck');
  assert.equal(client.pendingCount, 0);
});

test('requests the app checks with Windows Hello first get the time a person needs', () => {
  for (const method of ['items.get', 'items.reveal', 'notes.get', 'cards.fill', 'logins.copy', 'attachments.list', 'attachments.read']) {
    assert.equal(asksPerson(method), true, method);
  }
  assert.equal(asksPerson('logins.find'), false);
});

test('reconnected: told once after a lost connection, when the app itself answers again; never on the first one or after our own disconnect()', async () => {
  const { client, ports } = setup();
  let told = 0;
  client.on('reconnected', () => { told++; });
  const ask = () => { const p = client.request('status').catch((err) => err); return { p, port: ports.at(-1) }; };
  let { p, port } = ask();
  port.reply({ id: port.sent.at(-1).id, result: {} });
  await p;
  assert.equal(told, 0, 'the first connection');

  port.onDisconnect.fire(port);
  ({ p, port } = ask());
  port.reply({ id: port.sent.at(-1).id, error: { code: 'agent_unavailable', message: 'not running' } });
  await p;
  assert.equal(told, 0, 'only the host is back');
  port.onDisconnect.fire(port);
  ({ p, port } = ask());
  port.reply({ event: 'lock_state', data: { locked: false } });
  assert.equal(told, 1);
  port.reply({ id: port.sent.at(-1).id, result: {} });
  await p;
  assert.equal(told, 1, 'once');

  client.disconnect();
  ({ p, port } = ask());
  port.reply({ id: port.sent.at(-1).id, result: {} });
  await p;
  assert.equal(told, 1);
});
