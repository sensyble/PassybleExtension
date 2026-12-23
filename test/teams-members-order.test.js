// The order in which browser mode deals with a members list the core changes by itself after a manager left
// (background/teams/browser-teams.js; Core docs/ARCHITECTURE.md 15.5): make it, store the file, upload it, say it, and
// save the home vault last. The home vault remembers the newest list it saw and refuses older files, so a list that is
// nowhere else would lock this person out. The service worker is stopped after every single step of each story, then a
// new one starts. The stand-in core follows the real one's rules about lists: a due change is made by a save, a merge or
// pqMaintain and never while the vault can't be uploaded, and the home vault remembers only lists the server had
// (downloaded, merged, or named by `uploaded`). Demo data only.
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
function world({ left = true, resistant = true, unsigned = [], unusable = [], lost = [] } = {}) {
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
      const listOf = (v) => ({ epoch: v.epoch, by: v.by });
      const openVault = (file, old = false) => {
        const { local, ...v } = unpack(file);
        // The newest list the server had; this browser's own file says so when that isn't the file's.
        let published = local?.published || listOf(v);
        if (old !== w.newer(trust, v)) throw new Error(old ? 'not needed' : b.refusal);
        if (!old && w.newer(published, trust)) trust = published;
        let uploads = true;
        let sent = null;
        let notice = null;
        const change = () => {
          if (!v.left || !uploads || old || b.waiting) return false;
          if (b.keyFails) { notice = { ...notice, key_change_failed: true }; return false; }
          Object.assign(v, { epoch: v.epoch + 1, by: name, left: false });
          notice = { ...notice, rotated_after_leave: true, ...(lost.length ? { lost_access: lost } : {}) };
          return true;
        };
        const publish = (list) => {
          const news = w.newer(list, published);
          if (news) published = list;
          if (w.newer(list, trust)) trust = list;
          return news;
        };
        const take = () => { const n = notice; notice = null; return n; };
        const info = () => ({ vault_id: 'v-team', org: 'org-demo', account: 'acc-demo', role: 'manage', anchored: true, quantum_resistant: resistant,
          epoch: v.epoch, key_epoch: v.epoch, signed_by: v.by, key_change_due: v.left, old_copy: old, waiting_for: b.waiting || null,
          members: [{ account: 'acc-demo', role: 'manage' }, ...unsigned.map((account) => ({ account, role: 'edit', unsigned_key: true })),
            ...unusable.map((account) => ({ account, role: 'edit', waiting: true, unusable_key: true }))] });
        const readOnly = () => { if (old) throw new Error('share.old_copy'); };
        return {
          info: () => ok(info()),
          summaries: () => ok({ vault_id: 'v-team', role: 'manage', can_edit: !old, can_reveal: true,
            summaries: [...v.items].map((id) => ({ id, title: id, kind: 'login', username: '' })) }),
          item: (id) => JSON.stringify({ id, title: id, username: 'demo', password: 'demo-pass', urls: [] }),
          takeNotice: () => ok(take()),
          setUploadAllowed: (on) => { uploads = on; },
          pqMaintain: (json) => { b.maintains.push(JSON.parse(json)); return ok({ changed: change() }); },
          save: () => { readOnly(); change(); return pack({ ...v, local: { published } }); },
          uploadCopy: () => {
            readOnly();
            if (b.waiting) { b.copiesWhileWaiting = (b.copiesWhileWaiting || 0) + 1; throw new Error('share.newer_list_elsewhere'); }
            // As the real one: whatever was said about uploads.
            const was = uploads;
            uploads = true;
            change();
            uploads = was;
            sent = { mark: `m${v.epoch}-${v.items.size}`, list: listOf(v) };
            return { file: pack(v), mark: sent.mark, free: () => {} };
          },
          uploaded: (mark) => ok({ dirty: sent?.mark === mark && publish(sent.list) }),
          merge: (f) => {
            readOnly();
            const { local: _, ...theirs } = unpack(f);
            if (b.waiting === 'newer_list') throw new Error(b.refusal);
            const before = JSON.stringify([...v.items].sort());
            for (const i of theirs.items) v.items.add(i);
            if (w.newer(theirs, v)) Object.assign(v, { epoch: theirs.epoch, by: theirs.by, left: theirs.left });
            publish(listOf(theirs));
            const made = change();
            if (b.refusedList) { notice = { ...notice, refused: [b.refusedList] }; b.refusedList = null; }
            return ok({ dirty: made || before !== JSON.stringify([...v.items].sort()), notice: take() });
          },
          upsert: (text) => { readOnly(); const m = /"(new-\d)"/.exec(text); if (m) v.items.add(m[1]); return ok({ id: 'i1' }); },
          confirmOldCopy: (confirm, items, remove, directory) => {
            b.confirmed = { confirm, items, remove: JSON.parse(remove), directory: JSON.parse(directory) };
            if (confirm !== `c${v.epoch}-${trust.epoch}`) throw new Error('share.old_copy_changed');
            if (!uploads) throw new Error('share.no_upload');
            old = false;
            published = trust;
            Object.assign(v, { epoch: trust.epoch + 1, by: name, left: false });
            return ok(info());
          },
        };
      };
      const openShared = (file) => openVault(file);
      const oldCopyPreview = (file) => {
        const v = unpack(file);
        if (!w.newer(trust, v)) throw new Error('share.old_copy_not_needed');
        return ok({ signed_by: v.by, signer_fingerprint: 'FP-BOB', signer_status: { status: 'pinned' }, accepted_before: true, lists_behind: trust.epoch - v.epoch,
          key_replaced_since: true, written_at: 1, role: 'manage', can_confirm: 'yes', pins: [{ account: 'acc-bob', status: 'pinned' }], changes: [],
          members: [{ account: 'acc-demo', role: 'manage' }, { account: 'acc-bob', role: 'edit' }, { account: 'acc-eve', role: 'edit' }],
          confirm: `c${v.epoch}-${trust.epoch}`, ...b.preview });
      };
      const agent = { ensureKeyset: () => ok({ fingerprint: 'fp-demo', public_keys: {} }), openShared, ...(b.noOldCopies ? {} : { oldCopyPreview, openOldCopy: (file) => openVault(file, true) }),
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
          me: async () => {
            if (!b.online) throw failure('network');
            w.planAsked = (w.planAsked || 0) + 1;
            return { id: 'acc-demo', entitlements: { orgs: [{ id: 'org-demo', kind: 'team', role: 'member', cloud: w.planLive }] } };
          },
          members: async () => ({ members: [{ account_id: 'acc-bob', email: 'bob@example.com' }, { account_id: 'acc-victor', email: 'victor@example.com' }] }),
          personKeys: async (org, account) => ({ keys: { account, enc_pub: `fp-${account}`, kem_pub: 'kem', sig2: 's' } }),
        },
        files: {
          download: async (device, path, etag) => {
            if (!b.online) throw failure('network');
            if (w.suspended) throw failure('account_suspended');
            return etag === `e${w.server.rev}` ? { unchanged: true, etag } : { file: w.server.file, etag: `e${w.server.rev}` };
          },
          upload: async (device, path, file, etag) => {
            // Only ever a whole vault, for the version it was made from: no upload is a question.
            assert.ok(unpack(file).items.has('old') && /^e\d+$/.test(etag), `upload with ${etag}`);
            w.puts = (w.puts || 0) + 1;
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
  const { local, ...stored } = unpack(rec.file);
  assert.deepEqual(stored, server, when);
  if (local) assert.equal(local.published.epoch, server.epoch, `${when}: the stored file knows that the server has its list`);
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
  w.me.home = { list: { epoch: 9, by: 'bob' } };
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

test('a plan that isn\'t live, with nothing here to send: no new key until the account service says that it is, and no upload to find out', async () => {
  const w = mine();
  w.planLive = false;
  await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: w.server.file, etag: 'e1', dirty: false, entry: SHARED });
  await w.me.cloud.set({ account: 'acc-demo', plan: { 'v-team': 'subscription_inactive' } });
  for (const t of [w.me.worker(), w.me.worker()]) {
    await t.refresh({ force: true });
    const v = await vaultOf(t);
    assert.deepEqual([v.error?.code, v.can_edit, v.key_change_due], ['subscription_inactive', false, true]);
  }
  assert.equal(unpack((await w.me.store.all())[0].file).left, true);
  assert.deepEqual([w.uploads, w.puts, w.planAsked], [[], undefined, 2]);
  w.planLive = true;
  await settled(w, ['old'], 'live again');
  assert.deepEqual([w.uploads, w.puts], [['browser'], 1]);
  const asked = w.planAsked;
  await w.me.worker().refresh({ force: true });
  assert.equal(w.planAsked, asked, 'a live plan is not asked for');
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

// The core's texts are its keys here.
const byKey = async (fn) => {
  GLUE.coreMessageIs = (msg, key) => msg === key;
  try { await fn(); } finally { delete GLUE.coreMessageIs; }
};

test('nothing the home vault remembers names a list before the server has it, also while the upload can\'t happen', async () => {
  const w = mine();
  const teams = w.me.worker();
  w.me.beforeUpload = async () => { assert.deepEqual(w.me.home.list, { epoch: 5, by: 'mallory' }); w.asked = true; };
  await teams.refresh({ force: true });
  assert.equal(w.asked, true);
  assert.deepEqual(w.me.home.list, { epoch: 6, by: 'browser' }, 'remembered at once when it arrived');
});

test('a newer members list seen by another device: items are saved and stay here, nothing is uploaded, and it is not an error', async () => {
  const w = mine();
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  w.uploads.length = 0;
  w.me.waiting = 'newer_list';
  w.server = { file: pack({ epoch: 6, by: 'bob', left: true, items: ['old', 'theirs'] }), rev: 30 };
  await teams.refresh({ force: true });
  await add(teams, 'new-1');
  const again = w.me.worker();
  for (const t of [teams, again]) {
    await t.refresh({ force: true });
    const v = await vaultOf(t);
    assert.deepEqual([v.waiting_for, v.error, v.can_edit, v.open], ['newer_list', null, true, true]);
  }
  assert.deepEqual(w.uploads, []);
  const [rec] = await w.me.store.all();
  assert.equal(rec.dirty, true);
  assert.equal(rec.upload, undefined);
  assert.ok(unpack(rec.file).items.has('new-1'));
  assert.equal(unpack(rec.file).items.has('theirs'), false);
  assert.equal(w.me.copiesWhileWaiting, undefined, 'waiting_for is looked at first');
  assert.deepEqual((await again.syncNow()).failed, [{ vault: 'Demo Team', code: 'newer_list' }], 'Sync now never calls it done');
  // The list arrived.
  w.me.waiting = null;
  w.server = { file: pack({ epoch: 9, by: 'bob', left: false, items: ['old', 'theirs'] }), rev: 31 };
  await settled(w, ['old', 'theirs', 'new-1'], 'over');
});

test('a members list the core refused: who signed it and who was only in it is said by name, at once, and the members can\'t be changed', async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  w.me.waiting = 'manager';
  w.me.refusedList = { signed_by: 'acc-victor', at_the_same_time: false, kept_ours: true, replaced: false, members_only_there: ['acc-bob'], managers_only_there: [] };
  w.server = { file: pack({ epoch: 5, by: 'mallory', left: false, items: ['old', 'theirs'] }), rev: 40 };
  await teams.refresh({ force: true });
  const n = (await teams.model()).browser.notices.find((x) => x.kind === 'refused');
  assert.deepEqual([n.signed_by, n.members_only_there, n.kept_ours, n.who], ['victor@example.com', ['bob@example.com'], true, undefined]);
  assert.deepEqual(w.uploads, []);
  assert.equal((await vaultOf(teams)).waiting_for, 'manager');
});

test('refused lists of one person are one notice until it is dismissed; from the third on it says how to end it', async () => {
  const w = mine({ left: false });
  let teams = w.me.worker();
  await teams.refresh({ force: true });
  let rev = 50;
  const refuse = async (over) => {
    w.me.refusedList = { signed_by: 'acc-victor', at_the_same_time: false, kept_ours: true, replaced: false, members_only_there: [], managers_only_there: [], ...over };
    w.server = { ...w.server, rev: rev++ };
    await teams.refresh({ force: true });
    return (await teams.model()).browser.notices.filter((x) => x.kind === 'refused');
  };
  await refuse({ at_the_same_time: true });
  const [, first] = await refuse({ members_only_there: ['acc-bob'] });
  // Kept over a restarted service worker.
  teams = w.me.worker();
  let list = await refuse({ members_only_there: ['acc-bob', 'acc-eve'], replaced: true });
  assert.deepEqual(list.map((n) => [n.same_time, n.again, n.replaced, n.members_only_there]),
    [[true, false, false, []], [false, false, true, ['bob@example.com', 'acc-eve']]]);
  // What was shown before the second one came is dismissed: the joined notice stays.
  await teams.dismiss([first.id]);
  list = await refuse({ kept_ours: false });
  assert.deepEqual(list.map((n) => [n.same_time, n.kept_ours, n.again]), [[true, true, false], [false, true, true], [false, false, true]]);
  assert.equal((await teams.dismiss(list.map((n) => n.id))).browser.notices.length, 0);
  assert.deepEqual((await refuse({})).map((n) => n.again), [false], 'counted anew');
});

test('a listed key that can\'t be used has its own notice, not the one that asks for an update', async () => {
  const w = mine({ unusable: ['acc-bob'], lost: ['acc-bob'] });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const { notices } = await (async () => (await teams.model()).browser)();
  assert.deepEqual(notices.find((n) => n.kind === 'unusable_key').people, ['acc-bob']);
  assert.equal(notices.some((n) => n.kind === 'lost_access'), false);
});

/** The server only has an older copy than this browser remembers. */
function lockedOut(opts) {
  const w = mine({ left: true, ...opts });
  w.me.home = { list: { epoch: 50, by: 'nobody' } };
  w.me.refusal = 'share.members_rollback';
  return w;
}

test('an older copy: refused, shown with everyone in it, and open to read only after the look; nothing is stored over the file here', () => byKey(async () => {
  const w = lockedOut();
  const mineFile = pack({ epoch: 7, by: 'bob', left: true, items: ['old', 'mine'] });
  await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: mineFile, etag: 'e0', dirty: false, own: true, entry: SHARED });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const v = await vaultOf(teams);
  assert.deepEqual([v.error.code, v.old_copy, v.open], ['rollback', 'offered', false]);
  assert.deepEqual((await w.me.store.all())[0].file, mineFile);
  const copy = await teams.oldCopy('v-team');
  assert.deepEqual(copy.members.map((m) => [m.name, m.you]), [['acc-demo', true], ['bob@example.com', false], ['acc-eve', false]]);
  assert.equal(copy.confirm, 'c7-50', 'the file of this browser, not the download');
  assert.equal(copy.items_may_be_changed, false);
  await assert.rejects(teams.openOldCopy('v-team', 'c1-1'), { code: 'old_copy_changed' });
  await teams.openOldCopy('v-team', copy.confirm);
  const now = await vaultOf(teams);
  assert.deepEqual([now.open, now.can_edit, now.old_copy, now.error], [true, false, 'open', null]);
  await assert.rejects(add(teams, 'new-1'), { code: 'read_only' });
  await assert.rejects(teams.handle('logins.fill', { id: 'old', url: 'https://example.com' }, async () => ({})), { code: 'old_copy' });
  assert.deepEqual((await teams.syncNow()).failed, [{ vault: 'Demo Team', code: 'rollback' }]);
  assert.equal((await vaultOf(teams)).old_copy, 'open', 'a sync leaves it open');
  assert.deepEqual([w.me.home.list.epoch, w.uploads.length], [50, 0]);
  assert.deepEqual((await w.me.store.all())[0].file, mineFile);
  // The newer file came back: it opens as usual.
  w.server = { file: pack({ epoch: 51, by: 'bob', left: false, items: ['old', 'theirs'] }), rev: 60 };
  await teams.refresh({ force: true });
  const healed = await vaultOf(teams);
  assert.deepEqual([healed.old_copy, healed.error, healed.can_edit], ['', null, true]);
}));

test('a new key from a downloaded older copy: only after the user knew about the items, without who they left out, and not for everybody', () => byKey(async () => {
  const w = lockedOut();
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const copy = await teams.oldCopy('v-team');
  assert.equal(copy.items_may_be_changed, true);
  const say = { confirm: copy.confirm, remove: ['acc-eve'] };
  await assert.rejects(teams.confirmOldCopy('v-team', say), { code: 'old_copy_items' });
  w.me.preview = { accepted_before: false };
  await assert.rejects(teams.confirmOldCopy('v-team', { ...say, itemsMayBeChanged: true }), { code: 'fingerprint_mismatch' });
  w.me.preview = { can_confirm: 'no' };
  assert.equal((await teams.oldCopy('v-team')).can_confirm, 'no');
  await assert.rejects(teams.confirmOldCopy('v-team', { ...say, itemsMayBeChanged: true, compared: true }), { code: 'read_only_member' });
  assert.equal(w.me.confirmed, undefined);
  w.me.preview = {};
  assert.deepEqual(await teams.confirmOldCopy('v-team', { ...say, itemsMayBeChanged: true }), { uploaded: true, code: '' });
  assert.deepEqual([w.me.confirmed.remove, w.me.confirmed.directory.map((k) => k.account)], [['acc-eve'], ['acc-bob']]);
  assert.equal(unpack(w.server.file).epoch, 51);
  await settled(w, ['old'], 'confirmed');
}));

test('a new key from an older copy, stopped after any step: the vault works in the end, and until then the home vault stays as it was', () => byKey(async () => {
  for (let n = 1; ; n++) {
    const w = lockedOut();
    const stopped = await until(w.me, n, async () => {
      const teams = w.me.worker();
      await teams.refresh({ force: true });
      const { confirm } = await teams.oldCopy('v-team');
      await teams.confirmOldCopy('v-team', { confirm, itemsMayBeChanged: true });
    });
    const [rec] = await w.me.store.all();
    if (rec) await settled(w, ['old'], `step ${n}`);
    else assert.equal(w.me.home.list.epoch, 50, `step ${n}`);
    if (!stopped) { assert.ok(n > 2, `${n} steps`); break; }
  }
}));

test('a plan that isn\'t live: no new key from an older copy, said as nobody added or removed', () => byKey(async () => {
  const w = lockedOut();
  w.planLive = false;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const { confirm } = await teams.oldCopy('v-team');
  await assert.rejects(teams.confirmOldCopy('v-team', { confirm, itemsMayBeChanged: true }), { code: 'no_upload' });
  assert.deepEqual([w.me.confirmed, w.uploads.length, w.puts], [undefined, 0, undefined]);
}));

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
