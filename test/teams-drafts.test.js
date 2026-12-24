// Unsaved changes of a shared vault's items go when the account loses that vault (background/teams/browser-teams.js), and only
// then: not while nobody said so. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams } from '../src/background/teams/browser-teams.js';
import { memoryTeamsStore } from '../src/background/teams/teams-store.js';

const ok = (result) => JSON.stringify({ result });
const vault = (id) => ({ vault_id: id, vault_path: `/dav/demo/${id}.vault`, label: id, role: 'edit' });

function world() {
  const w = { locked: false, account: { id: 'acc-1', email: 'demo@example.com' }, shared: [vault('v-a'), vault('v-b')], deviceError: null, orgsError: null,
    signIn: true, seen: {}, dropped: [], clock: 10_000_000 };
  const openShared = (_file, _path, ref) => ({
    info: () => ok({ vault_id: ref?.vault_id || 'v-a', role: 'edit', members: [], anchored: true }),
    summaries: () => ok({ vault_id: 'v-a', role: 'edit', can_edit: true, can_reveal: true, summaries: [] }),
    takeNotice: () => ok(null), save: () => new Uint8Array([1]), merge: () => ok({ dirty: false }), ref: () => ({}),
  });
  w.teams = createBrowserTeams({
    glue: async () => ({ multiForUrl: () => ok([]), multiSearch: () => ok([]), multiDefaultSaveVault: () => ok(null), policyCheck: () => ok([]),
      publicKeysCheck: () => ok({ valid: true, fingerprint: 'fp' }), sendSeal: () => ok({}), sendLink: () => ok('') }),
    local: {
      info: async () => ({ locked: w.locked, hasVault: true }), vaultAccess: async () => ({ kind: 'password' }),
      withAgent: async (fn) => fn({ ensureKeyset: () => ok({ fingerprint: 'fp', public_keys: {} }), homeSummaries: () => ok({ vault_id: 'home', summaries: [] }),
        pinSet: () => ok({}), pinKeys: () => ok({}), openShared }, { locked: w.locked, generation: 1 }),
      request: async () => ({}), releaseCopy: () => {},
    },
    account: { current: async () => w.account, base: async () => 'https://account.example.test' },
    orgApi: {
      orgs: async () => {
        if (w.orgsError) throw w.orgsError;
        return { organisations: w.left ? [] : [{ id: 'org', name: 'Demo', kind: 'team', role: 'member', keys: 'ok', policy: null, sign_in_ok: w.signIn }] };
      },
      invites: async () => ({ invites: [] }), confirmations: async () => ({ pending: [] }), orgVaults: async () => ({ vaults: [] }), putKeys: async () => ({}),
      cloudDevice: async () => {
        if (w.deviceError) throw w.deviceError;
        return structuredClone({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo', shared: w.shared });
      },
    },
    files: { download: async () => ({ file: new Uint8Array([1]), etag: 'e1' }), upload: async () => ({ etag: 'e2' }) },
    sends: {}, store: memoryTeamsStore(), seen: { get: async () => w.seen, set: async (s) => { w.seen = { ...w.seen, ...s }; } },
    dropDrafts: async (ids) => { if (w.held) throw new Error('not in browser mode'); w.dropped.push(ids); }, deviceName: () => 'Browser', homeName: () => 'My vault', now: () => w.clock, log: { debug() {} }, random: () => 0.5, cloudAlarm: async () => {}, online: () => true,
  });
  w.check = async (change = {}) => { Object.assign(w, change); w.clock += 60 * 60_000; await w.teams.refresh({ force: true }).catch(() => {}); return w.dropped.splice(0); };
  return w;
}

test('a vault the service no longer lists: its drafts are deleted once', async () => {
  const w = world();
  assert.deepEqual(await w.check(), []);
  assert.deepEqual(await w.check({ shared: [vault('v-a')] }), [['v-b']]);
  assert.deepEqual(await w.check(), []);
  assert.deepEqual(await w.check({ shared: [] }), [['v-a']]);
});

test('not without a fresh answer, nor while a sign-in rule holds something back, nor for another account', async () => {
  const w = world();
  await w.check();
  const err = Object.assign(new Error('x'), { status: 0, code: 'network' });
  assert.deepEqual(await w.check({ shared: [], deviceError: err }), []);
  assert.deepEqual(await w.check({ left: true, deviceError: Object.assign(new Error('x'), { status: 403, code: 'device_approval_required' }) }), []);
  assert.deepEqual(await w.check({ left: false, deviceError: null, orgsError: err }), []);
  assert.deepEqual(await w.check({ orgsError: null, signIn: false, shared: [vault('v-a')] }), []);
  assert.deepEqual(await w.check({ signIn: true, account: { id: 'acc-2', email: 'other@example.com' } }), []);
});

test('refused while the vault waits for its move into the app: the next answer does it', async () => {
  const w = world();
  await w.check();
  assert.deepEqual(await w.check({ held: true, shared: [vault('v-a')] }), []);
  assert.deepEqual(await w.check({ held: false }), [['v-b']]);
});

test('locked at that moment: the next answer after the unlock does it', async () => {
  const w = world();
  await w.check();
  assert.deepEqual(await w.check({ locked: true, shared: [vault('v-a')] }), []);
  assert.deepEqual(await w.check({ locked: false }), [['v-b']]);
});
