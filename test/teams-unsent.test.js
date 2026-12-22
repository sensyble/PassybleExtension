// Changes to a shared vault that haven't reached the server yet (background/teams/browser-teams.js): they survive a
// restart, a hold and a session that ended by itself, and are merged and sent, never replaced by the server's copy.
// The stand-in vault is a set of item names; merging it leaves it "not dirty" as the core does when only this side is
// ahead. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams } from '../src/background/teams/browser-teams.js';
import { memoryTeamsStore } from '../src/background/teams/teams-store.js';

const ok = (result) => JSON.stringify({ result });
const GLUE = {
  multiForUrl: () => ok([]), multiSearch: () => ok([]), multiDefaultSaveVault: () => ok(null), policyCheck: () => ok([]),
  publicKeysCheck: () => ok({ valid: true, fingerprint: 'fp-ada' }), sendSeal: () => ok({}), sendLink: () => ok(''),
};
const SHARED = { vault_id: 'v-team', vault_path: '/dav/demo/team.vault', label: 'Demo Team', role: 'edit' };
const pack = (items) => new TextEncoder().encode(JSON.stringify([...items].sort()));
const unpack = (file) => new Set(JSON.parse(new TextDecoder().decode(file)));
const offline = () => Object.assign(new Error('no answer'), { status: 0, code: 'network' });

/** One server and one account for several "workers" (a new `worker()` is a restarted service worker). */
function world() {
  const w = {
    store: memoryTeamsStore(), clock: 10_000_000, server: { items: new Set(['old']), rev: 1 }, uploads: 0, online: true, locked: false,
    shared: [{ ...SHARED }], account: { id: 'acc-demo', email: 'demo@example.com' }, orgsError: null, deviceError: null, policy: null,
    confirmed: [], orgVaults: async () => ({ vaults: [] }), pending: [], beforeUpload: null, seen: {},
  };
  const openShared = (file) => {
    const items = unpack(file);
    return {
      items,
      info: () => ok({ vault_id: 'v-team', role: 'edit', members: [], anchored: true }),
      summaries: () => ok({ vault_id: 'v-team', role: 'edit', can_edit: true, can_reveal: true, summaries: [] }),
      takeNotice: () => ok(null),
      save: () => pack(items),
      merge: (f) => { for (const i of unpack(f)) items.add(i); return ok({ dirty: false }); },
      upsert: (text) => { const m = /"(new-\d)"/.exec(text); if (m) items.add(m[1]); return ok({ id: 'i1' }); },
    };
  };
  w.worker = () => createBrowserTeams({
    glue: async () => GLUE,
    local: {
      info: async () => ({ locked: w.locked, hasVault: true }),
      vaultAccess: async () => ({ kind: 'password' }),
      withAgent: async (fn) => fn({
        ensureKeyset: () => ok({ fingerprint: 'fp-demo', public_keys: {} }),
        homeSummaries: () => ok({ vault_id: 'home', can_edit: true, can_reveal: true, summaries: [] }),
        pinSet: () => ok({}), pinKeys: () => ok({}), openShared,
      }, { locked: w.locked, generation: 1 }),
      request: async () => ({}),
      releaseCopy: () => {},
    },
    account: { current: async () => w.account, base: async () => 'https://account.example.test' },
    orgApi: {
      orgs: async () => {
        if (w.orgsError) throw w.orgsError;
        return { organisations: [{ id: 'org-demo', name: 'Demo Team', kind: 'team', role: 'member', keys: 'ok', policy: w.policy }] };
      },
      invites: async () => ({ invites: [] }),
      cloudDevice: async () => {
        if (w.deviceError) throw w.deviceError;
        return structuredClone({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo-token', shared: w.shared });
      },
      confirmations: async () => ({ pending: w.pending }),
      orgVaults: async (id) => w.orgVaults(id),
      confirm: async (...a) => { w.confirmed.push(a); },
      putKeys: async () => ({}),
      secondPassword: async () => {},
    },
    files: {
      download: async (device, path, etag) => {
        if (!w.online) throw offline();
        if (etag === `e${w.server.rev}`) return { unchanged: true, etag };
        return { file: pack(w.server.items), etag: `e${w.server.rev}` };
      },
      upload: async (device, path, file, etag) => {
        if (!w.online) throw offline();
        await w.beforeUpload?.();
        if (etag !== `e${w.server.rev}`) return { conflict: true };
        w.uploads++;
        w.server = { items: unpack(file), rev: w.server.rev + 1 };
        return { etag: `e${w.server.rev}` };
      },
    },
    sends: {},
    store: w.store,
    seen: { get: async () => w.seen, set: async (s) => { w.seen = { ...w.seen, ...s }; } },
    deviceName: () => 'Browser', homeName: () => 'My vault', now: () => w.clock, log: { debug: () => {} },
    random: () => 0.5, cloudAlarm: async () => {}, online: () => w.online,
  });
  return w;
}

const add = (teams, title) => teams.handle('logins.create', { vault: 'v-team', fields: { title } }, async () => ({}));
const kinds = (teams) => teams.model().then((m) => (m?.browser?.notices || []).map((n) => n.kind));

test('a change saved offline survives a restart and is merged with the server\'s newer copy, never replaced by it', async () => {
  const w = world();
  const first = w.worker();
  await first.refresh();
  w.online = false;
  await add(first, 'new-1');
  assert.equal((await w.store.all())[0].dirty, true, 'kept as not sent');

  w.server = { items: new Set(['old', 'theirs']), rev: 2 };
  w.online = true;
  await w.worker().refresh();
  assert.deepEqual([...w.server.items].sort(), ['new-1', 'old', 'theirs'], 'both sides are on the server');
  const [rec] = await w.store.all();
  assert.equal(rec.dirty, false);
  assert.deepEqual([...unpack(rec.file)].sort(), ['new-1', 'old', 'theirs']);
});

test('the same without a restart: the next check sends the change', async () => {
  const w = world();
  const teams = w.worker();
  await teams.refresh();
  w.online = false;
  await add(teams, 'new-1');
  w.online = true;
  w.clock += 10 * 60_000;
  await teams.refresh({ force: true });
  assert.ok(w.server.items.has('new-1'));
  assert.equal(w.uploads, 1, 'sent once');
});

test('a second change made while the first one uploads is still marked as not sent until it is', async () => {
  const w = world();
  const teams = w.worker();
  await teams.refresh();
  let second = null;
  w.beforeUpload = async () => {
    if (second) return;
    second = add(teams, 'new-2');
    await new Promise((r) => setTimeout(r, 5));
  };
  await add(teams, 'new-1');
  await second;
  await teams.refresh({ force: true });
  assert.ok(w.server.items.has('new-1') && w.server.items.has('new-2'));
  const [rec] = await w.store.all();
  assert.equal(rec.dirty, false);
  assert.ok(unpack(rec.file).has('new-2'));
});

test('a vault put on hold by sign-in rules keeps its unsent change and isn\'t called removed; it goes up when the hold ends', async () => {
  const w = world();
  const first = w.worker();
  await first.refresh();
  w.online = false;
  await add(first, 'new-1');
  w.online = true;
  w.shared = [{ ...SHARED, held: true, hold_reason: 'second_factor' }];
  const held = w.worker();
  await held.refresh();
  assert.equal(w.uploads, 0);
  assert.equal((await w.store.all())[0].dirty, true);
  assert.equal(held.active, false, 'not open while on hold');
  assert.equal((await kinds(held)).includes('removed'), false);

  w.shared = [{ ...SHARED }];
  await w.worker().refresh();
  assert.ok(w.server.items.has('new-1'));
});

test('a session that ended by itself keeps unsent changes for the same account; another account and an explicit sign-out don\'t', async () => {
  const w = world();
  const first = w.worker();
  await first.refresh();
  w.online = false;
  await add(first, 'new-1');
  w.online = true;
  w.orgsError = Object.assign(new Error('signed out'), { code: 'signed_out' });
  await w.worker().refresh();
  assert.equal((await w.store.all()).length, 1, 'kept');

  w.orgsError = null;
  w.account = { id: 'acc-other', email: 'other@example.com' };
  await w.worker().refresh();
  assert.equal(w.server.items.has('new-1'), false, 'never sent as somebody else');

  const x = world();
  const teams = x.worker();
  await teams.refresh();
  x.online = false;
  await add(teams, 'new-1');
  await teams.signedOut();
  assert.deepEqual(await x.store.all(), []);
});

test('sendUnsent: sends what waits before a sign-out, and says how many vaults it couldn\'t', async () => {
  const w = world();
  const teams = w.worker();
  await teams.refresh();
  assert.equal(await teams.sendUnsent(), 0);
  w.online = false;
  await add(teams, 'new-1');
  assert.equal(await teams.sendUnsent({ waitMs: 200 }), 1);
  w.online = true;
  assert.equal(await teams.sendUnsent({ waitMs: 2000 }), 0);
  assert.ok(w.server.items.has('new-1'));
});

test('a failed device list says nothing about removed vaults', async () => {
  const w = world();
  await w.worker().refresh();
  w.deviceError = Object.assign(new Error('no answer'), { code: 'network' });
  const teams = w.worker();
  await teams.refresh();
  assert.equal((await kinds(teams)).includes('removed'), false);
  assert.equal((await w.store.all()).length, 1);
});

test('secure send is offered only when no organisation forbids it', async () => {
  const w = world();
  const teams = w.worker();
  await teams.refresh();
  assert.equal((await teams.model()).browser.send, true);
  w.policy = { send_allowed: false };
  await teams.refresh({ force: true });
  assert.equal((await teams.model()).browser.send, false);
});
