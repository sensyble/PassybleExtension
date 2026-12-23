// The order in which browser mode deals with a members list the core changes by itself after a manager left
// (background/teams/browser-teams.js; Core docs/ARCHITECTURE.md 15.5): make it, store the file, upload it, say it, and
// save the home vault last. The home vault remembers the newest list it saw and refuses older files, so a list that is
// nowhere else would lock this person out. The service worker is stopped after every single step of each story, then a
// new one starts. The stand-in core follows the real one's rules about lists; demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams, pqAccounts } from '../src/background/teams/browser-teams.js';
import { memoryCloudState } from '../src/background/teams/browser-teams.js';
import { memoryTeamsStore } from '../src/background/teams/teams-store.js';

const ok = (result) => JSON.stringify({ result });
const GLUE = {
  multiForUrl: () => ok([]), multiSearch: () => ok([]), multiDefaultSaveVault: () => ok(null), policyCheck: () => ok([]),
  publicKeysCheck: () => ok({ valid: true, fingerprint: 'fp-ada' }), sendSeal: () => ok({}), sendLink: () => ok(''),
};
const SHARED = { vault_id: 'v-team', vault_path: '/dav/demo/team.vault', label: 'Demo Team', role: 'manage', org: 'org-demo' };
const pack = (v) => new TextEncoder().encode(JSON.stringify({ ...v, items: [...v.items].sort() }));
const unpack = (file) => { const v = JSON.parse(new TextDecoder().decode(file)); return { ...v, items: new Set(v.items) }; };
const failure = (code) => Object.assign(new Error(code), { status: 0, code });
const forever = new Promise(() => {});

/**
 * One server and any number of browsers. A file is `{ epoch, by, left, items }`: the members list's number and maker,
 * and whether somebody who left still has the key (a manager's device then has to make a new list).
 */
function world({ left = true, resistant = true, unsigned = [], lost = [] } = {}) {
  const w = { server: { file: pack({ epoch: 5, by: 'mallory', left, items: ['old'] }), rev: 1 }, uploads: [], planLive: true, mode: null };
  w.newer = (a, b) => a.epoch > b.epoch || (a.epoch === b.epoch && a.by > b.by);

  w.browser = (name) => {
    const b = { name, home: { list: { epoch: 0, by: '' } }, store: memoryTeamsStore(), cloud: memoryCloudState(), seen: {}, online: true,
      steps: 0, stopAt: Infinity, storeFails: false, keyFails: false, maintains: [],
      refusal: 'this copy of the shared vault is older than one your devices already opened' };
    // Everything that outlives the worker goes through here; the worker is gone after step `stopAt`.
    const step = async (what) => {
      if (b.steps >= b.stopAt) await forever;
      b.steps += 1;
      const out = await what();
      if (b.steps >= b.stopAt) { b.stopped(); await forever; }
      return out;
    };
    const lists = () => [unpack(w.server.file)];

    b.worker = () => {
      let trust = b.home.list; // the home vault in memory
      const openShared = (file) => {
        const v = unpack(file);
        if (w.newer(trust, v)) throw new Error(b.refusal);
        trust = { epoch: v.epoch, by: v.by };
        let stored = trust;
        let notice = null;
        const change = () => {
          if (!v.left) return false;
          if (b.keyFails) { notice = { ...notice, key_change_failed: true }; return false; }
          Object.assign(v, { epoch: v.epoch + 1, by: name, left: false });
          notice = { ...notice, rotated_after_leave: true, ...(lost.length ? { lost_access: lost } : {}) };
          return true;
        };
        const take = () => { const n = notice; notice = null; return n; };
        return {
          info: () => ok({ vault_id: 'v-team', org: 'org-demo', account: 'acc-demo', role: 'manage', anchored: true, quantum_resistant: resistant,
            key_epoch: v.epoch, members: [{ account: 'acc-demo', role: 'manage' }, ...unsigned.map((account) => ({ account, role: 'edit', unsigned_key: true }))] }),
          summaries: () => ok({ vault_id: 'v-team', role: 'manage', can_edit: true, can_reveal: true, summaries: [] }),
          takeNotice: () => ok(take()),
          pqMaintain: (json) => { b.maintains.push(JSON.parse(json)); return ok({ changed: change() }); },
          save: () => { change(); stored = { epoch: v.epoch, by: v.by }; return pack(v); },
          merge: (f) => {
            const theirs = unpack(f);
            const before = JSON.stringify([...v.items].sort());
            for (const i of theirs.items) v.items.add(i);
            if (w.newer(theirs, v)) Object.assign(v, { epoch: theirs.epoch, by: theirs.by, left: theirs.left });
            // A merge makes a change that is due at once, and the home vault learns the lists that count as stored.
            for (const l of [stored, theirs]) if (w.newer(l, trust)) trust = { epoch: l.epoch, by: l.by };
            const made = change();
            return ok({ dirty: made || before !== JSON.stringify([...v.items].sort()), notice: take() });
          },
          upsert: (text) => { const m = /"(new-\d)"/.exec(text); if (m) v.items.add(m[1]); return ok({ id: 'i1' }); },
        };
      };
      const agent = { ensureKeyset: () => ok({ fingerprint: 'fp-demo', public_keys: {} }), openShared,
        homeSummaries: () => ok({ vault_id: 'home', can_edit: true, can_reveal: true, summaries: [] }) };
      let turn = Promise.resolve();
      const saveHome = async () => {
        if (trust === b.home.list) return;
        await step(async () => {
          b.home = { list: trust };
          const held = [...lists(), ...(await b.store.all()).map((r) => unpack(r.file))];
          if (!held.some((l) => !w.newer(trust, l))) b.lockedOut = `the home vault of ${name} names list ${trust.epoch} by ${trust.by}, which no file has`;
        });
      };
      return createBrowserTeams({
        glue: async () => GLUE,
        local: {
          info: async () => ({ locked: false, hasVault: true }),
          vaultAccess: async () => ({ kind: b.linked ? 'linked' : 'password' }),
          withAgent: (fn) => {
            const run = turn.then(async () => { try { return await fn(agent, { locked: false, generation: 1 }); } finally { await saveHome(); } });
            turn = run.catch(() => {});
            return run;
          },
          request: async () => ({}), releaseCopy: () => {},
        },
        account: { current: async () => ({ id: 'acc-demo', email: 'demo@example.com' }), base: async () => 'https://account.example.test' },
        orgApi: {
          orgs: async () => {
            if (!b.online) throw failure('network');
            return { organisations: [{ id: 'org-demo', name: 'Demo Team', kind: 'team', role: 'member', keys: 'ok', policy: w.mode ? { password_mode: w.mode } : null }] };
          },
          invites: async () => ({ invites: [] }),
          cloudDevice: async () => ({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo-token', shared: [{ ...SHARED }] }),
          confirmations: async () => ({ pending: [] }), putKeys: async () => ({}), features: async () => ({ kem_keys: true }), secondPassword: async () => {},
          personKeys: async (org, account) => ({ keys: { account, enc_pub: `fp-${account}`, kem_pub: 'kem', sig2: 's' } }),
        },
        files: {
          download: async (device, path, etag) => {
            if (!b.online) throw failure('network');
            if (w.suspended) throw failure('account_suspended');
            return etag === `e${w.server.rev}` ? { unchanged: true, etag } : { file: w.server.file, etag: `e${w.server.rev}` };
          },
          upload: async (device, path, file, etag) => {
            if (!b.online) throw failure('network');
            if (!w.planLive) throw failure('subscription_inactive');
            await b.beforeUpload?.();
            if (etag !== `e${w.server.rev}`) return { conflict: true };
            await step(async () => { w.server = { file, rev: w.server.rev + 1 }; w.uploads.push(name); });
            if (b.answerLost) { b.answerLost = false; throw failure('network'); }
            return { etag: `e${w.server.rev}` };
          },
        },
        sends: {},
        store: { ...b.store, put: async (rec) => { if (b.storeFails) throw new Error('disk full'); return step(() => b.store.put(rec)); } },
        cloudState: b.cloud,
        seen: { get: async () => b.seen, set: async (s) => { b.seen = { ...b.seen, ...s }; } },
        deviceName: () => 'Browser', homeName: () => 'My vault', now: () => (b.clock = (b.clock || 10_000_000) + 1000), log: { debug: () => {} },
        random: () => 0.5, cloudAlarm: async () => {}, online: () => b.online,
      });
    };
    return b;
  };
  return w;
}

const add = (teams, title) => teams.handle('logins.create', { vault: 'v-team', fields: { title } }, async () => ({}));
const kindsOf = async (teams) => ((await teams.model())?.browser?.notices || []).map((n) => n.kind);
const vaultOf = async (teams) => (await teams.model()).vaults[0];

/** Runs `story` (which ends when the worker is stopped) and says whether it was stopped. */
async function until(b, stopAt, story) {
  b.steps = 0;
  b.stopAt = stopAt;
  const stopped = new Promise((resolve) => { b.stopped = () => resolve(true); });
  const out = await Promise.race([story().then(() => false), stopped]);
  b.stopAt = Infinity;
  return out;
}

/** The story with the worker stopped after each of its steps, one world for each; `after` checks what is left. */
async function atEveryStep(make, story, after) {
  for (const resistant of [false, true]) {
    let n = 1;
    for (; n < 60; n++) {
      const w = make({ resistant });
      const stopped = await until(w.me, n, () => story(w));
      await after(w, `${resistant ? 'quantum-resistant' : 'classic'}, ${stopped ? `stopped after step ${n}` : 'not stopped'}`);
      if (!stopped) break;
    }
    assert.ok(n > 2 && n < 60, `${n} steps`);
  }
}

/** A new worker, online: the vault opens, and in the end every browser and the server have one list without the old key. */
async function settled(w, items, when) {
  assert.equal(w.me.lockedOut, undefined, when);
  w.me.online = true;
  w.me.beforeUpload = null;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const v = await vaultOf(teams);
  assert.equal(v.error, null, when);
  assert.equal(v.open, true, when);
  const server = unpack(w.server.file);
  assert.equal(server.left, false, `${when}: the key somebody who left has is replaced`);
  for (const i of items) assert.ok(server.items.has(i), `${when}: ${i} is on the server`);
  const [rec] = await w.me.store.all();
  assert.equal(rec.dirty, false, when);
  assert.deepEqual(rec.file, w.server.file, when);
  // Another device of this person, with a copy of the home vault as this browser has it now.
  const other = w.browser('phone');
  other.home = { list: w.me.home.list };
  const there = other.worker();
  await there.refresh({ force: true });
  assert.equal((await vaultOf(there)).error, null, `${when}: the other device opens it`);
}

function mine(opts) {
  const w = world(opts);
  w.me = w.browser('browser');
  return w;
}

test('after a manager left: the new key is stored, uploaded and only then said, also in a quantum-resistant vault nobody waits for', async () => {
  const w = mine();
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.deepEqual(w.me.maintains[0], [], 'asked with an empty directory');
  assert.equal(unpack(w.server.file).epoch, 6);
  assert.deepEqual(w.uploads, ['browser']);
  assert.ok((await kindsOf(teams)).includes('rotated'));
  await teams.refresh({ force: true });
  assert.equal(w.uploads.length, 1, 'once');
});

test('stopped after any step of a first open: the vault opens again everywhere and the new key gets out', async () => {
  await atEveryStep(mine, (w) => w.me.worker().refresh({ force: true }), (w, when) => settled(w, ['old'], when));
});

test('stopped after any step of a change saved offline and the sync that follows', async () => {
  await atEveryStep(mine, async (w) => {
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    w.server = { file: pack({ epoch: 8, by: 'bob', left: true, items: ['old', 'theirs'] }), rev: 9 };
    w.me.online = false;
    await add(teams, 'new-1');
    w.saved = true;
    w.me.online = true;
    await teams.refresh({ force: true });
  }, (w, when) => settled(w, w.saved ? ['old', 'theirs', 'new-1'] : ['old'], when));
});

test('two uploads in a row lose to somebody else\'s: what was merged is stored before the home vault remembers it, whatever step is the last', async () => {
  await atEveryStep(mine, async (w) => {
    const teams = w.me.worker();
    let theirs = 2;
    w.me.beforeUpload = async () => {
      if (!theirs) return;
      theirs -= 1;
      const v = unpack(w.server.file);
      // The second one is no newer than the list this browser made on top of the first.
      w.server = { file: pack({ epoch: v.epoch + (theirs ? 3 : 1), by: 'bob', left: true, items: [...v.items, `bob-${theirs}`] }), rev: w.server.rev + 1 };
    };
    await teams.refresh({ force: true });
  }, (w, when) => settled(w, ['old'], when));
});

test('two browsers open it at once: they settle on one list, whichever stops when', async () => {
  await atEveryStep((opts) => { const w = mine(opts); w.bob = w.browser('zoe'); return w; }, async (w) => {
    const teams = w.me.worker();
    let raced = false;
    w.me.beforeUpload = async () => {
      if (raced) return;
      raced = true;
      await w.bob.worker().refresh({ force: true });
    };
    await teams.refresh({ force: true });
  }, async (w, when) => {
    await settled(w, ['old'], when);
    const bob = w.bob.worker();
    await bob.refresh({ force: true });
    assert.equal((await vaultOf(bob)).error, null, when);
  });
});

test('offline: opening alone makes no list and stores nothing', async () => {
  const w = mine();
  await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: w.server.file, etag: 'e1', dirty: false, entry: SHARED });
  w.me.online = false;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.equal(await teams.ensureOpen(), true);
  assert.deepEqual(w.me.home.list, { epoch: 5, by: 'mallory' });
  assert.equal((await w.me.store.all())[0].dirty, false);
  assert.deepEqual(w.me.maintains, []);
});

test('this browser can\'t store the file: the home vault keeps the old list, nothing is said, and the next check tries again', async () => {
  const w = mine();
  await w.me.worker().refresh({ force: true });
  const file = pack({ epoch: 9, by: 'bob', left: true, items: ['old'] });
  w.server = { file, rev: 20 };
  await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file, etag: 'e20', dirty: false, entry: SHARED });
  await w.me.cloud.remove();
  const teams = w.me.worker();
  w.me.storeFails = true;
  await teams.refresh({ force: true });
  assert.deepEqual(w.me.home.list, { epoch: 9, by: 'bob' });
  assert.equal((await kindsOf(teams)).includes('rotated'), false, 'not said');
  w.me.storeFails = false;
  await teams.refresh({ force: true });
  assert.equal(unpack(w.server.file).epoch, 10);
  assert.ok((await kindsOf(teams)).includes('rotated'));
});

test('the answer to an upload never came: the same file on the server is not merged as somebody else\'s', async () => {
  const w = mine();
  w.me.answerLost = true;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.equal((await kindsOf(teams)).includes('rotated'), false, 'not said while it may not be there');
  await w.me.worker().refresh({ force: true });
  assert.equal(w.uploads.length, 1);
  assert.equal((await w.me.store.all())[0].dirty, false);
  const again = w.me.worker();
  await again.refresh({ force: true });
  assert.ok((await kindsOf(again)).includes('rotated'), 'said after a restart too');
});

test('a second change saved during an upload that lost to another copy never takes that copy back', async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  let second = null;
  w.me.beforeUpload = async () => {
    if (second) return;
    w.server = { file: pack({ epoch: 5, by: 'mallory', left: false, items: ['old', 'theirs'] }), rev: w.server.rev + 1 };
    second = add(teams, 'new-2');
    await new Promise((r) => setTimeout(r, 5));
  };
  await add(teams, 'new-1');
  await second;
  assert.deepEqual([...unpack(w.server.file).items].sort(), ['new-1', 'new-2', 'old', 'theirs']);
});

test('a vault this browser can\'t upload to (a plan that isn\'t live, a Team rule) gets no new list here', async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  w.planLive = false;
  await add(teams, 'new-1');
  assert.equal((await vaultOf(teams)).can_edit, false);
  // A manager leaves while the plan isn't live.
  w.server = { file: pack({ epoch: 7, by: 'mallory', left: true, items: ['old'] }), rev: w.server.rev + 1 };
  for (const t of [teams, w.me.worker()]) await t.refresh({ force: true });
  const [rec] = await w.me.store.all();
  assert.equal(unpack(rec.file).by, 'mallory', 'no list of this browser\'s own');
  assert.ok(unpack(rec.file).items.has('new-1'), 'the unsent change waits');
  assert.deepEqual(w.uploads, []);
  w.planLive = true;
  await settled(w, ['old', 'new-1'], 'live again');

  const x = mine();
  x.mode = 'second_password';
  x.me.linked = true;
  const ruled = x.me.worker();
  await ruled.refresh({ force: true });
  x.server = { file: pack({ epoch: 6, by: 'mallory', left: true, items: ['old', 'theirs'] }), rev: 2 };
  await ruled.refresh({ force: true });
  assert.equal((await vaultOf(ruled)).open, true);
  assert.deepEqual(x.uploads, []);
  assert.deepEqual(x.me.maintains, []);
  assert.equal(unpack((await x.me.store.all())[0].file).left, true);
});

test('an account that is no longer suspended: its vault can be changed again, also after a restart', async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  w.suspended = true;
  await teams.refresh({ force: true });
  const again = w.me.worker();
  await again.refresh({ force: true });
  assert.equal((await vaultOf(again)).can_edit, false);
  w.suspended = false;
  await again.refresh({ force: true });
  const v = await vaultOf(again);
  assert.equal(v.can_edit, true);
  assert.equal(v.error, null);
});

test('members who lost access, keys not confirmed and a key that couldn\'t be replaced are said, kept across a restart, and dismissed', async () => {
  const w = mine({ unsigned: ['acc-carol', 'acc-dan'], lost: ['acc-victor'] });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.deepEqual(w.me.maintains[0].map((k) => k.account), ['acc-carol', 'acc-dan'], 'their published keys go into the same list');
  const again = w.me.worker();
  const { notices } = (await again.refresh({ force: true })).browser;
  const byKind = Object.fromEntries(notices.map((n) => [n.kind, n]));
  assert.equal(byKind.lost_access.count, 1);
  assert.equal(byKind.unsigned_key.count, 2);
  assert.equal(byKind.lost_access.accounts, undefined, 'account ids stay in the background');
  await again.dismiss([byKind.lost_access.id, byKind.unsigned_key.id, byKind.rotated.id]);
  const left = await kindsOf(again);
  for (const k of ['lost_access', 'unsigned_key', 'rotated']) assert.equal(left.includes(k), false, k);

  const x = mine();
  x.me.keyFails = true;
  const failing = x.me.worker();
  await failing.refresh({ force: true });
  await failing.refresh({ force: true });
  const failed = (await failing.model()).browser.notices.filter((n) => n.kind === 'key_failed');
  assert.equal(failed.length, 1, 'said once, however often it is tried');
  await failing.dismiss([failed[0].id]);
  await failing.refresh({ force: true });
  assert.equal((await kindsOf(failing)).includes('key_failed'), false, 'stays dismissed for the same key');
  x.me.keyFails = false;
  await failing.refresh({ force: true });
  assert.equal(unpack(x.server.file).left, false);
  assert.deepEqual((await kindsOf(failing)).filter((k) => ['key_failed', 'rotated'].includes(k)), ['rotated']);
});

test('pqAccounts: a member whose new key isn\'t confirmed is looked up in a quantum-resistant vault', () => {
  assert.deepEqual(pqAccounts({ account: 'a', quantum_resistant: true, members: [{ account: 'a' }, { account: 'b', unsigned_key: true }, { account: 'c' }] }), ['b']);
});

test('a vault an earlier version locked out: refused as an older copy, in any language of the core', async () => {
  const w = mine();
  w.me.home = { list: { epoch: 50, by: 'nobody' } };
  w.me.refusal = 'Diese Kopie des geteilten Tresors ist veraltet';
  GLUE.coreMessageIs = (msg, key) => key === 'share.members_rollback' && msg === w.me.refusal;
  try {
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    assert.equal((await vaultOf(teams)).error.code, 'rollback');
    assert.deepEqual(w.uploads, []);
  } finally {
    delete GLUE.coreMessageIs;
  }
});
