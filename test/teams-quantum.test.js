// Quantum-resistant sharing in browser mode (background/teams/browser-teams.js): this account's keys are published
// again with their X-Wing key when the core says so, a manager's browser lets the core upgrade a shared vault to
// version 4 (or give waiting members access) with the members' published keys, and the "older Passyble" cases are
// said in the popup's words. Fakes for the account service, Passyble Cloud and the WebAssembly; demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams, PQ_CHECK_MS, pqAccounts, pqView } from '../src/background/teams/browser-teams.js';
import { memoryTeamsStore } from '../src/background/teams/teams-store.js';
import { memoryStore } from '../src/background/teams/teams-store.js';
import { TeamsHttpError } from '../src/background/teams/org-api.js';
import { sharedWithMe, teamsErrorKey } from '../src/shared/vaults.js';

const ok = (result) => JSON.stringify({ result });
const failed = (code, message) => JSON.stringify({ error: { code, message } });

const TEAM = 'org-team';
const VAULT = 'v-team';
const SHARED = [{ org: TEAM, vault_id: VAULT, vault_path: 'shared/team.pass', label: 'Demo Team', kind: 'org', role: 'manage' }];

/** Demo public keys; `kem` adds the X-Wing key and its sig2 (Passyble 0.2). The fake fingerprint is `enc_pub`. */
const keysOf = (account, enc, kem = false) => ({ account, enc_pub: enc, sig_pub: `${enc}-sig`, created_at: 1, sig: 'demo-sig',
  ...(kem ? { kem_pub: `${enc}-kem`, sig2: 'demo-sig2' } : {}) });
const ME = keysOf('acc-me', 'EEEE-7777', true);
const ME_CLASSIC = keysOf('acc-me', 'EEEE-7777');
const BOB = keysOf('acc-bob', 'BBBB-2222');
const BOB_PQ = keysOf('acc-bob', 'BBBB-2222', true);
const ALICE_PQ = keysOf('acc-alice', 'AAAA-5555', true);
const fp = (keys) => keys.enc_pub;
const member = (keys, extra = {}) => ({ account: keys.account, role: 'edit', fingerprint: fp(keys), ...extra });

const GLUE = {
  multiForUrl: () => ok([]), multiSearch: () => ok([]), policyCheck: () => ok([]), sendSeal: () => ok({}), sendLink: () => ok(''),
  multiDefaultSaveVault: () => ok({ vault_id: 'home' }),
  publicKeysCheck: (json) => { const k = JSON.parse(json); return ok({ valid: k?.sig === 'demo-sig', fingerprint: k?.enc_pub ?? '', kem: !!k?.kem_pub }); },
};

function memorySeen() {
  let value = {};
  return { get: async () => structuredClone(value), set: async (v) => { value = structuredClone(v); } };
}

/**
 * The fake agent and its one SharedVault. `vault.info` is what the core says about it; `pqMaintain` upgrades it
 * (as the core does) once every other member is in the directory with an X-Wing key.
 */
function setup({ role = 'manage', members = [member(ME, { role: 'manage' }), member(BOB), member(ALICE_PQ)], resistant = false,
  published = ME_CLASSIC, uploadedAt = 100, needsPublish = true, askApi = true, directory = { [BOB.account]: BOB, [ALICE_PQ.account]: ALICE_PQ },
  openError = null, pending = [], pqApi = true, keysError = null, features = () => ({ kem_keys: true }), keyStore = memoryStore('id') } = {}) {
  const log = { calls: [], added: [], puts: [], infos: 0, keysGets: 0, maintains: [], asked: [], personKeys: [], uploads: 0, confirmed: [] };
  const vault = { resistant, members: structuredClone(members) };
  const clock = { now: 1_000_000 };
  const info = () => ({ vault_id: VAULT, org: TEAM, account: ME.account, role, members: structuredClone(vault.members), anchored: true,
    signed_by: ME.account, signer_fingerprint: fp(ME), quantum_resistant: vault.resistant });
  const others = () => vault.members.filter((m) => m.account !== ME.account);
  const sv = {
    info: () => ok(info()),
    summaries: () => ok({ vault_id: VAULT, role, can_edit: role !== 'view', can_reveal: true, summaries: [] }),
    takeNotice: () => ok(null),
    item: () => 'null',
    signerStatus: () => ok({ status: 'pinned' }),
    save: () => new Uint8Array([1]),
    merge: () => ok({ dirty: false }),
    changeMembers: (json) => {
      for (const c of JSON.parse(json)) {
        if (vault.resistant && c.op === 'add' && !c.keys.kem_pub) {
          return failed('invalid_params', `${c.keys.account} uses an older Passyble. Ask them to update Passyble, then add them again`);
        }
        vault.members.push(member(c.keys, { role: c.role }));
        log.calls.push(`change:${c.op}:${c.keys.account}`);
        log.added.push(c.keys);
      }
      return ok(info());
    },
  };
  if (pqApi) {
    Object.assign(sv, {
      pqStatus: (json) => {
        const dir = JSON.parse(json);
        const behind = vault.resistant ? others().filter((m) => m.waiting).map((m) => m.account)
          : others().filter((m) => !dir.some((k) => k.account === m.account && k.kem_pub)).map((m) => m.account);
        return ok({ quantum_resistant: vault.resistant, behind, can_upgrade: role === 'manage' && !vault.resistant, can_grant: false });
      },
      pqMaintain: (json) => {
        const dir = JSON.parse(json);
        log.maintains.push(dir.map((k) => k.account).sort());
        const ready = (m) => dir.some((k) => k.account === m.account && k.kem_pub);
        if (!vault.resistant && others().every(ready)) { vault.resistant = true; return ok({ changed: true }); }
        if (vault.resistant && others().some((m) => m.waiting && ready(m))) {
          for (const m of vault.members) if (ready(m)) delete m.waiting;
          return ok({ changed: true });
        }
        return ok({ changed: false });
      },
    });
  }
  const agent = {
    ensureKeyset: () => ok({ fingerprint: fp(ME), public_keys: ME }),
    homeSummaries: () => ok({ vault_id: 'home', can_edit: true, can_reveal: true, summaries: [] }),
    openShared: () => { if (openError) throw new Error(openError); return sv; },
    contactPinStatus: () => ok({ status: 'pinned' }),
    pinContact: (json) => { const k = JSON.parse(json); log.calls.push(`pin:${k.account}`); return ok({ account: k.account, fingerprint: fp(k) }); },
    unpinnedChanges: () => ok([]),
  };
  if (askApi) {
    agent.keysNeedPublish = (account, publishedJson) => {
      assert.equal(account, ME.account);
      log.asked.push(publishedJson === undefined ? null : JSON.parse(publishedJson));
      return ok({ needed: typeof needsPublish === 'function' ? needsPublish(publishedJson) : needsPublish });
    };
  }
  const server = { keys: published, uploadedAt };
  const teams = createBrowserTeams({
    glue: async () => GLUE,
    local: {
      info: async () => ({ locked: false, hasVault: true }),
      vaultAccess: async () => ({ kind: 'password' }),
      withAgent: async (fn) => fn(agent, { locked: false, generation: 1 }),
      request: async () => ({}),
      releaseCopy: () => {},
    },
    account: { current: async () => ({ id: ME.account, email: 'me@example.com' }), base: async () => 'https://account.example.test' },
    orgApi: {
      orgs: async () => ({ organisations: [{ id: TEAM, kind: 'team', name: 'Demo Team', role: 'admin', keys: 'ok', policy: {} }],
        sharing_keys: server.keys ? { fingerprint: fp(server.keys), uploaded_at: server.uploadedAt } : null }),
      keys: async () => {
        log.keysGets++;
        if (keysError) throw keysError;
        if (!server.keys) throw new TeamsHttpError(404, 'keys_missing', '');
        return { keys: structuredClone(server.keys), fingerprint: fp(server.keys), uploaded_at: server.uploadedAt };
      },
      features: async () => { log.infos++; return features(); },
      putKeys: async (keys) => { log.puts.push(keys); server.keys = keys; server.uploadedAt += 1; return { fingerprint: fp(keys) }; },
      invites: async () => ({ invites: [] }),
      cloudDevice: async () => ({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo-token', shared: SHARED }),
      confirmations: async () => ({ pending: structuredClone(pending) }),
      confirm: async (org, account) => { log.confirmed.push(account); },
      orgVaults: async () => ({ vaults: [{ id: 'reg-team', vault_id: VAULT, people: [{ account_id: BOB.account, role: 'edit' }] }] }),
      personKeys: async (org, account) => {
        assert.equal(org, TEAM);
        log.personKeys.push(account);
        if (!directory[account]) throw new TeamsHttpError(404, 'keys_missing', '');
        return { keys: structuredClone(directory[account]), fingerprint: fp(directory[account]) };
      },
      secondPassword: async () => {},
    },
    files: {
      download: async () => ({ file: new TextEncoder().encode(VAULT), etag: 'e1' }),
      upload: async () => { log.uploads++; return { etag: 'e2' }; },
    },
    sends: {},
    store: memoryTeamsStore(),
    seen: memorySeen(),
    keyStore,
    deviceName: () => 'Browser',
    homeName: () => 'My vault',
    now: () => clock.now,
    log: { debug: () => {} },
  });
  return { teams, log, vault, server, clock, directory };
}

test('pqAccounts: before the upgrade every other member, after it only those waiting', () => {
  const info = { account: 'a', quantum_resistant: false, members: [{ account: 'a' }, { account: 'b' }, { account: 'c', waiting: true }] };
  assert.deepEqual(pqAccounts(info), ['b', 'c']);
  assert.deepEqual(pqAccounts({ ...info, quantum_resistant: true }), ['c']);
  assert.deepEqual(pqAccounts(null), []);
  assert.deepEqual(pqAccounts({ account: 'a' }), []);
});

test('pqView: names it could not check against the account service are not counted', () => {
  const status = { quantum_resistant: false, behind: ['acc-bob'], can_upgrade: true, can_grant: false };
  assert.deepEqual(pqView(status, false), { quantum_resistant: false, behind: 0, known: false });
  assert.deepEqual(pqView(status, true), { quantum_resistant: false, behind: 1, known: true });
  assert.deepEqual(pqView({ quantum_resistant: true, behind: ['acc-victor'] }, false), { quantum_resistant: true, behind: 1, known: true });
  assert.equal(pqView(null, true), null);
});

test('keys: classic keys on the service are published again with the X-Wing key, then left alone', async () => {
  const { teams, log, server } = setup({ needsPublish: (json) => !JSON.parse(json ?? 'null')?.kem_pub });
  await teams.refresh({ force: true });
  assert.equal(log.keysGets, 1);
  assert.deepEqual(log.asked, [ME_CLASSIC], 'the core is asked with what the service has');
  assert.deepEqual(log.puts, [ME]);
  assert.ok(log.puts[0].kem_pub && log.puts[0].sig2, 'v2 keys');
  // The next refresh: the service's new keys are fetched once (uploaded_at changed), and nothing is sent again.
  await teams.refresh({ force: true });
  assert.equal(log.keysGets, 2);
  assert.deepEqual(log.asked.at(-1), ME);
  assert.equal(log.puts.length, 1);
  // Unchanged on the service: no second fetch; the core is still asked (another device may have added a seed).
  await teams.refresh({ force: true });
  assert.equal(log.keysGets, 2);
  assert.equal(log.asked.length, 3);
  assert.equal(log.puts.length, 1);
  assert.deepEqual(server.keys, ME);
});

test('keys: none on the service yet (or keys_missing) are published; a failed fetch sends nothing', async () => {
  const none = setup({ published: null });
  await none.teams.refresh({ force: true });
  assert.equal(none.log.keysGets, 0, 'sharing_keys null: nothing to fetch');
  assert.deepEqual(none.log.asked, [null]);
  assert.deepEqual(none.log.puts, [ME]);

  const missing = setup({ keysError: new TeamsHttpError(404, 'keys_missing', '') });
  await missing.teams.refresh({ force: true });
  assert.deepEqual(missing.log.asked, [null]);
  assert.deepEqual(missing.log.puts, [ME]);

  const offline = setup({ keysError: new TeamsHttpError(0, 'network', '') });
  const model = await offline.teams.refresh({ force: true });
  assert.deepEqual(offline.log.asked, []);
  assert.deepEqual(offline.log.puts, []);
  assert.equal(model.browser.error, 'network');
});

test('keys: the core says they are current: nothing is uploaded, even with a new uploaded_at', async () => {
  const { teams, log } = setup({ published: ME, needsPublish: false });
  await teams.refresh({ force: true });
  assert.equal(log.puts.length, 0);
});

test('keys: a WebAssembly without keysNeedPublish keeps the fingerprint check', async () => {
  const same = setup({ askApi: false, published: ME_CLASSIC });
  await same.teams.refresh({ force: true });
  assert.equal(same.log.keysGets, 0);
  assert.equal(same.log.puts.length, 0, 'same fingerprint: nothing sent');
  const none = setup({ askApi: false, published: null });
  await none.teams.refresh({ force: true });
  assert.deepEqual(none.log.puts, [ME]);
});

test('a manager: the vault becomes quantum-resistant once every member has updated, then it is uploaded', async () => {
  const { teams, log, vault, clock, directory } = setup();
  let model = await teams.refresh({ force: true });
  // Bob is on 0.1.4: his keys have no X-Wing key, so nothing changes.
  assert.deepEqual(log.personKeys.sort(), ['acc-alice', 'acc-bob'], 'only the other members are looked up');
  assert.deepEqual(log.maintains, [['acc-alice', 'acc-bob']]);
  assert.equal(log.uploads, 0);
  assert.equal(vault.resistant, false);
  assert.deepEqual(model.vaults[0].pq, { quantum_resistant: false, behind: 1, known: true });
  const popup = sharedWithMe(model);
  assert.equal(popup.pqBehind, 1);
  assert.equal(popup.vaults[0].pqBehind, 1);

  // Bob updates. Within 15 minutes the keys aren't fetched again; the core still runs with the ones kept.
  directory[BOB.account] = BOB_PQ;
  clock.now += PQ_CHECK_MS - 1;
  await teams.pull('alarm').catch(() => {});
  await teams.refresh({ force: true });
  assert.equal(log.personKeys.length, 2, 'no new lookups');
  assert.ok(log.maintains.length >= 2);
  assert.equal(vault.resistant, false);

  clock.now += 2;
  model = await teams.refresh({ force: true });
  assert.equal(log.personKeys.length, 4);
  assert.equal(vault.resistant, true);
  assert.equal(log.uploads, 1, 'the upgraded vault went up');
  assert.deepEqual(model.vaults[0].pq, { quantum_resistant: true, behind: 0, known: true });
  assert.equal(sharedWithMe(model).pqBehind, 0);

  // Quantum-resistant with nobody waiting: no more lookups. The core is still asked, as a new key may be due after a
  // manager left, and without anything due nothing goes up.
  const calls = log.maintains.length;
  clock.now += PQ_CHECK_MS;
  await teams.refresh({ force: true });
  assert.ok(log.maintains.length > calls);
  assert.ok(log.maintains.slice(calls).every((dir) => !dir.length));
  assert.equal(log.uploads, 1);
  assert.equal(log.personKeys.length, 4);
});

test('a manager after "Upgrade now": only the waiting member is looked up and given access once updated', async () => {
  const { teams, log, vault, clock, directory } = setup({ resistant: true,
    members: [member(ME, { role: 'manage' }), member(BOB, { waiting: true }), member(ALICE_PQ)] });
  let model = await teams.refresh({ force: true });
  assert.deepEqual(log.personKeys, ['acc-bob']);
  assert.equal(log.uploads, 0);
  assert.deepEqual(model.vaults[0].pq, { quantum_resistant: true, behind: 1, known: true });
  directory[BOB.account] = BOB_PQ;
  clock.now += PQ_CHECK_MS;
  model = await teams.refresh({ force: true });
  assert.equal(vault.members.find((m) => m.account === BOB.account).waiting, undefined);
  assert.equal(log.uploads, 1);
  assert.deepEqual(model.vaults[0].pq, { quantum_resistant: true, behind: 0, known: true });
});

test('not a manager, or a WebAssembly without the API: no lookups and no upgrade', async () => {
  const editor = setup({ role: 'edit' });
  const model = await editor.teams.refresh({ force: true });
  assert.deepEqual(editor.log.personKeys, []);
  assert.deepEqual(editor.log.maintains, []);
  // A member's view: who is behind is not checked here, so not counted.
  assert.deepEqual(model.vaults[0].pq, { quantum_resistant: false, behind: 0, known: false });

  const older = setup({ pqApi: false });
  const m2 = await older.teams.refresh({ force: true });
  assert.deepEqual(older.log.personKeys, []);
  assert.equal(m2.vaults[0].pq, null);
});

test('a member waiting for access to a quantum-resistant vault: its own status, not "fix in the app"', async () => {
  const { teams } = setup({ role: 'edit', openError: "crypto: you get access to this quantum-resistant shared vault again once a manager's Passyble syncs it, which happens on its own after you update" });
  const model = await teams.refresh({ force: true });
  assert.deepEqual(model.vaults[0].error, { code: 'waiting_update', message: '' });
  const popup = sharedWithMe(model);
  assert.equal(popup.vaults[0].errorKey, 'teamsErrWaitingUpdate');
  assert.equal(popup.vaults[0].fixInApp, false);
  assert.equal(teamsErrorKey('waiting_update'), 'teamsErrWaitingUpdate');
});

test('confirm: someone on an older Passyble is not added to a quantum-resistant vault, and stays to confirm', async () => {
  const pendingBob = { account_id: BOB.account, email: 'bob@example.com', fingerprint: fp(BOB), keys: BOB, replaced: false,
    previous_fingerprint: null, vaults: ['reg-team'] };
  const { teams, log } = setup({ resistant: true, members: [member(ME, { role: 'manage' }), member(ALICE_PQ)], pending: [pendingBob] });
  await teams.refresh({ force: true });
  const res = await teams.confirm(TEAM, BOB.account, fp(BOB));
  assert.deepEqual(res, { added: 0, skipped: 0, left_out: [], needs_update: true });
  assert.deepEqual(log.confirmed, [], 'not recorded with the service');
  assert.equal(log.uploads, 0);
  assert.equal((await teams.model()).browser.confirm.length, 1, 'asked again once they updated');

  // Updated: the same confirmation adds them.
  pendingBob.keys = BOB_PQ;
  const again = setup({ resistant: true, members: [member(ME, { role: 'manage' }), member(ALICE_PQ)], pending: [{ ...pendingBob, keys: BOB_PQ }] });
  await again.teams.refresh({ force: true });
  assert.deepEqual(await again.teams.confirm(TEAM, BOB.account, fp(BOB)), { added: 1, skipped: 0, left_out: [] });
  assert.deepEqual(again.log.confirmed, [BOB.account]);
});

test('an older service gets the classic keys once, is asked again at each refresh, and gets the new part when updated', async () => {
  let kem; // no `features` at all before 0.2
  const { teams, log, server } = setup({ published: null, features: () => (kem === undefined ? {} : { kem_keys: kem }),
    needsPublish: (json) => !JSON.parse(json ?? 'null')?.kem_pub });
  for (kem of [undefined, false, 'yes']) {
    const model = await teams.refresh({ force: true });
    assert.deepEqual(log.puts, [ME_CLASSIC], 'the classic keys, without a field it would refuse, once');
    assert.equal(model.browser.error, '', 'nothing is wrong');
  }
  assert.equal(log.infos, 3);
  kem = true;
  await teams.refresh({ force: true });
  assert.deepEqual(log.puts, [ME_CLASSIC, ME]);
  assert.deepEqual(server.keys, ME);
  await teams.refresh({ force: true });
  assert.equal(log.infos, 4, 'published: not asked any more');
  assert.equal(log.puts.length, 2);
});

test('no usable answer about what the service takes: neither set of keys is sent', async () => {
  for (const published of [null, ME_CLASSIC]) {
    const { teams, log } = setup({ published, features: () => { throw new TeamsHttpError(503, 'network', ''); } });
    await teams.refresh({ force: true });
    assert.equal(log.infos, 1);
    assert.deepEqual(log.puts, []);
  }
});

test('a service that says it is older changes nothing about what is wrapped for others', async () => {
  const { teams, log, vault } = setup({ features: () => ({}), directory: { [BOB.account]: BOB_PQ, [ALICE_PQ.account]: ALICE_PQ } });
  await teams.refresh({ force: true });
  assert.deepEqual(log.puts, []);
  assert.equal(vault.resistant, true);
});

test('a hostile service holds back keys seen before: the vault still becomes quantum-resistant, also after a restart', async () => {
  const other = keysOf(BOB.account, 'MMMM-9999');
  // Left out: the new part, the person, or replaced by other keys than the members list has.
  for (const answer of [BOB, undefined, other]) {
    const keyStore = memoryStore('id');
    const first = setup({ keyStore, directory: { [BOB.account]: BOB_PQ } }); // Alice hasn't updated: no upgrade yet
    await first.teams.refresh({ force: true });
    assert.equal(first.vault.resistant, false);
    const { teams, log, vault } = setup({ keyStore, directory: { [BOB.account]: answer, [ALICE_PQ.account]: ALICE_PQ } });
    const model = await teams.refresh({ force: true });
    assert.equal(vault.resistant, true);
    assert.equal(log.uploads, 1);
    assert.equal(model.vaults[0].pq.behind, 0);
  }
});

test('a hostile service leaves the new part out of someone to confirm: they are added with it, never without', async () => {
  const entry = (keys) => ({ account_id: BOB.account, email: 'bob@example.com', fingerprint: fp(BOB), keys, replaced: false,
    previous_fingerprint: null, vaults: ['reg-team'] });
  const alone = [member(ME, { role: 'manage' }), member(ALICE_PQ)];
  for (const resistant of [false, true]) {
    const keyStore = memoryStore('id');
    await setup({ keyStore, pending: [entry(BOB_PQ)], members: alone }).teams.refresh({ force: true });
    // The session ended meanwhile, by the service's word: what was seen stays.
    const { teams, log } = setup({ keyStore, pending: [entry(BOB)], members: alone, resistant });
    await teams.signedOut({ keepUnsent: true });
    await teams.signedOut();
    await teams.refresh({ force: true });
    assert.deepEqual(await teams.confirm(TEAM, BOB.account, fp(BOB)), { added: 1, skipped: 0, left_out: [] });
    assert.deepEqual(log.added, [BOB_PQ]);
  }
});

test('someone on an older Passyble is still added; new keys of a person do not get the old ones part', async () => {
  const keyStore = memoryStore('id');
  await setup({ keyStore, directory: { [BOB.account]: BOB_PQ } }).teams.refresh({ force: true });
  const fresh = keysOf(BOB.account, 'BBBB-3333');
  const { teams, log } = setup({ keyStore, directory: {}, members: [member(ME, { role: 'manage' }), member(ALICE_PQ)], pending: [{ account_id: BOB.account, email: '', keys: fresh,
    fingerprint: fp(fresh), replaced: true, previous_fingerprint: fp(BOB), vaults: ['reg-team'] }] });
  await teams.refresh({ force: true });
  await teams.confirm(TEAM, BOB.account, fp(fresh));
  assert.deepEqual(log.added, [fresh]);
});

test('what was seen cannot be read: classic keys are not taken for the best there are, complete ones still work', async () => {
  const keyStore = { ...memoryStore('id'), all: async () => { throw new Error('broken'); } };
  const entry = (keys) => [{ account_id: BOB.account, email: '', fingerprint: fp(BOB), keys, replaced: false, previous_fingerprint: null, vaults: ['reg-team'] }];
  const alone = [member(ME, { role: 'manage' })];
  const bad = setup({ keyStore, members: alone, pending: entry(BOB) });
  await bad.teams.refresh({ force: true });
  await assert.rejects(bad.teams.confirm(TEAM, BOB.account, fp(BOB)));
  assert.deepEqual(bad.log.added, []);
  assert.deepEqual(bad.log.confirmed, []);
  const good = setup({ keyStore, members: alone, pending: entry(BOB_PQ) });
  await good.teams.refresh({ force: true });
  await good.teams.confirm(TEAM, BOB.account, fp(BOB));
  assert.deepEqual(good.log.added, [BOB_PQ]);
  const vault = setup({ keyStore, directory: { [BOB.account]: BOB_PQ, [ALICE_PQ.account]: ALICE_PQ } });
  await vault.teams.refresh({ force: true });
  assert.equal(vault.vault.resistant, true);
});
