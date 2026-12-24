// Editing and the trash in a shared vault of browser mode (background/teams/browser-teams.js): "Confirm each fill" counts
// for showing and changing a login, the rights decide, and what was put back or deleted for good goes to the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams } from '../src/background/teams/browser-teams.js';
import { memoryTeamsStore } from '../src/background/teams/teams-store.js';

const ok = (result) => JSON.stringify({ result });
const fail = (code) => JSON.stringify({ error: { code, message: code } });
const GLUE = { multiForUrl: (groups, url) => ok(!url ? [] : JSON.parse(groups).flatMap((g) => (g.vault_id === 'v-team' ? g.summaries : []).map((summary) => ({ vault_id: g.vault_id, summary })))), multiSearch: () => ok([]), multiDefaultSaveVault: () => ok(null), policyCheck: () => ok([]),
  publicKeysCheck: () => ok({ valid: true, fingerprint: 'fp' }), sendSeal: () => ok({}), sendLink: () => ok('') };
const refuse = async () => { throw new Error('the home vault was asked'); };

async function world({ role = 'edit', verify = false } = {}) {
  const w = { copied: [], clock: 10_000_000, uploads: 0, verify, live: new Map([['s1', { id: 's1', kind: 'login', title: 'Router', username: 'ops', password: 'demo-1', totp: 'JBSWY3DPEHPK3PXP' }]]), gone: new Map() };
  const sv = {
    info: () => ok({ vault_id: 'v-team', role, members: [], anchored: true }),
    summaries: () => ok({ vault_id: 'v-team', role, can_edit: role === 'edit', can_reveal: role !== 'fill',
      summaries: [...w.live.values()].map(({ id, kind, title, username }) => ({ id, kind, title, username })) }),
    takeNotice: () => ok(null), save: () => new Uint8Array([1]), merge: () => ok({ dirty: false }),
    item: (id) => JSON.stringify(w.live.get(id) || null),
    upsert: (text) => { const i = JSON.parse(text); w.live.set(i.id, i); return ok({ id: i.id }); },
    delete: (id) => { w.gone.set(id, w.live.get(id)); w.live.delete(id); return ok({ deleted: true }); },
    trash: () => ok({ items: [...w.gone.values()].map(({ id, kind, title }) => ({ id, kind, title, trashed_at: 1, purge_at: 2 })) }),
    restoreTrashed: (id) => { if (!w.gone.has(id)) return fail('not_found'); w.live.set(id, w.gone.get(id)); w.gone.delete(id); return ok({ restored: true }); },
    purgeTrashed: (id) => (w.gone.delete(id) ? ok({ purged: true }) : fail('not_found')),
  };
  w.teams = createBrowserTeams({
    glue: async () => GLUE,
    local: {
      info: async () => ({ locked: false, hasVault: true }), vaultAccess: async () => ({ kind: 'password' }),
      withAgent: async (fn) => fn({ ensureKeyset: () => ok({ fingerprint: 'fp-demo', public_keys: {} }),
        homeSummaries: () => ok({ vault_id: 'home', can_edit: true, can_reveal: true, summaries: [] }),
        pinSet: () => ok({}), pinKeys: () => ok({}), openShared: () => sv }, { locked: false, generation: 1 }),
      request: async () => ({}), releaseCopy: (text) => w.copied.push(text),
    },
    account: { current: async () => ({ id: 'acc-demo', email: 'demo@example.com' }), base: async () => 'https://account.example.test' },
    orgApi: { orgs: async () => ({ organisations: [{ id: 'org', name: 'Demo Team', kind: 'team', role: 'member', keys: 'ok', policy: null }] }),
      invites: async () => ({ invites: [] }), confirmations: async () => ({ pending: [] }), orgVaults: async () => ({ vaults: [] }),
      cloudDevice: async () => ({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo',
        shared: [{ vault_id: 'v-team', vault_path: '/dav/demo/team.vault', label: 'Demo Team', role }] }), putKeys: async () => ({}) },
    files: { download: async (d, p, etag) => (etag ? { unchanged: true, etag } : { file: new Uint8Array([1]), etag: 'e1' }),
      upload: async () => { w.uploads++; return { etag: 'e1' }; } },
    sends: {}, store: memoryTeamsStore(), seen: { get: async () => ({}), set: async () => {} }, settings: async () => ({ verify_each_fill: w.verify }),
    deviceName: () => 'Browser', homeName: () => 'My vault', now: () => w.clock, log: { debug: () => {} }, random: () => 0.5,
    cloudAlarm: async () => {}, online: () => true,
  });
  await w.teams.refresh();
  return w;
}

test('each use confirmed: a shared login is shown and changed only with a grant, and a check lasts for its edit', async () => {
  const w = await world({ verify: true });
  const call = (method, extra = {}, grant = null) => w.teams.handle(method, { id: 's1', ...extra }, refuse, { grant });
  const asked = { code: 'verification_required' };
  await assert.rejects(call('logins.get_for_edit'), asked);
  await assert.rejects(call('logins.update', { fields: { title: 'x' } }), asked);
  await assert.rejects(call('logins.delete'), asked);
  await assert.rejects(w.teams.code('s1'), asked);
  assert.equal(w.live.get('s1').title, 'Router');

  assert.equal((await call('logins.get_for_edit', {}, 'grant')).password, 'demo-1');
  assert.match((await w.teams.code('s1')).code, /^\d{6}$/);
  await call('logins.update', { fields: { title: 'Attic router' } });
  assert.equal(w.live.get('s1').title, 'Attic router');
  w.clock += 10 * 60_000;
  await assert.rejects(call('logins.delete'), asked, 'a while later it is asked again');
  await call('logins.get_for_edit', {}, 'grant');
  w.teams.lock();
  await assert.rejects(call('logins.get_for_edit'), asked, 'and after a lock');
  await call('logins.get_for_edit', {}, 'grant');
  await w.teams.signedOut();
  await w.teams.refresh({ force: true });
  await assert.rejects(call('logins.get_for_edit'), asked, 'and for the next account after a sign-out');
  assert.equal(await w.teams.code('other'), null, 'none of the shared vaults\' logins');
});

test('each use confirmed: a shared password or 2FA code is copied, a code read and an item deleted for good only with a grant', async () => {
  const w = await world({ verify: true });
  const url = 'https://router.example/';
  const call = (method, extra = {}, grant = null) => w.teams.handle(method, { id: 's1', url, ...extra }, refuse, { grant });
  const asked = { code: 'verification_required' };
  await assert.rejects(call('logins.copy', { field: 'password' }), asked);
  await assert.rejects(call('logins.copy', { field: 'totp' }), asked);
  await assert.rejects(call('totp.get'), asked);
  assert.deepEqual(w.copied, []);
  await call('logins.copy', { field: 'username' });
  await call('logins.copy', { field: 'password' }, 'grant');
  await call('logins.copy', { field: 'totp' }, 'grant');
  assert.deepEqual(w.copied.slice(0, 2), ['ops', 'demo-1']);
  assert.match(w.copied[2], /^\d{6}$/);
  assert.match((await call('totp.get', {}, 'grant')).code, /^\d{6}$/);
  await assert.rejects(call('totp.get'), asked, 'one check, one code');

  // The code right after a checked fill belongs to that fill, on the login's site only and not for long.
  await call('logins.fill', {}, 'grant');
  assert.match((await call('totp.get')).code, /^\d{6}$/);
  await call('logins.copy', { field: 'totp' });
  await assert.rejects(call('logins.copy', { field: 'totp', url: undefined }), asked);
  await assert.rejects(call('logins.copy', { field: 'password' }), asked);
  w.clock += 3 * 60_000;
  await assert.rejects(call('totp.get'), asked);
  await call('logins.fill', {}, 'grant');
  w.teams.lock();
  await assert.rejects(call('totp.get'), asked, 'nor after a lock');

  await call('logins.delete', {}, 'grant');
  await assert.rejects(w.teams.trashPurge('v-team', 's1'), asked);
  assert.ok(w.gone.has('s1'));
  await w.teams.trashRestore('v-team', 's1');
  await call('logins.delete', {}, 'grant');
  await w.teams.trashPurge('v-team', 's1', 'grant');
  assert.ok(!w.gone.has('s1'));
});

test('a save that may only add: a username the shared vault has for the site is neither changed nor doubled', async () => {
  const w = await world();
  const save = (username, password) => w.teams.handle('logins.save', { url: 'https://router.example/', username, password, only_new: true, vault: 'v-team' },
    async () => ({ action: 'save_new' })); // the home vault has none
  await assert.rejects(save('ops', 'demo-2'), { code: 'already_exists' });
  assert.deepEqual(await save('ops', 'demo-1').then((r) => [r.id, r.unchanged]), ['s1', true]);
  assert.deepEqual([w.live.size, w.live.get('s1').password], [1, 'demo-1']);
  await save('kim', 'demo-2');
  assert.equal(w.live.size, 2);
});

test('the trash of a shared vault: listed with its vault, put back and deleted for good, each sent to the server', async () => {
  const w = await world();
  await w.teams.handle('logins.delete', { id: 's1' }, refuse);
  const [row] = await w.teams.trash();
  assert.deepEqual([row.id, row.vault.id], ['s1', 'v-team']);
  let sent = w.uploads;
  await w.teams.trashRestore('v-team', 's1');
  assert.ok(w.live.has('s1') && w.uploads > sent);
  await w.teams.handle('logins.delete', { id: 's1' }, refuse);
  sent = w.uploads;
  await w.teams.trashPurge('v-team', 's1');
  assert.ok(!w.live.has('s1') && !w.gone.has('s1') && w.uploads > sent);
  await assert.rejects(w.teams.trashPurge('v-team', 's1'), { code: 'not_found' });
  await assert.rejects(w.teams.trashRestore('v-other', 's1'), { code: 'not_found' });
});

test('a vault the user may only view or fill from: no trash, nothing put back or deleted, a fill-only login never shown', async () => {
  for (const role of ['view', 'fill']) {
    const w = await world({ role });
    w.gone.set('g1', { id: 'g1', kind: 'login', title: 'Gone' });
    assert.deepEqual(await w.teams.trash(), []);
    await assert.rejects(w.teams.trashRestore('v-team', 'g1'), { code: 'read_only' });
    await assert.rejects(w.teams.trashPurge('v-team', 'g1'), { code: 'read_only' });
    await assert.rejects(w.teams.handle('logins.update', { id: 's1', fields: { title: 'x' } }, refuse), { code: 'read_only' });
    await assert.rejects(w.teams.handle('logins.delete', { id: 's1' }, refuse), { code: 'read_only' });
    if (role === 'fill') {
      await assert.rejects(w.teams.handle('logins.get_for_edit', { id: 's1' }, refuse), { code: 'fill_only' });
      await assert.rejects(w.teams.code('s1'), { code: 'fill_only' });
    }
    assert.ok(w.gone.has('g1') && w.live.has('s1'));
  }
});
