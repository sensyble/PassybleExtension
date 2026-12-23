// The order in which browser mode deals with a members list the core changes by itself after a manager left
// (background/teams/browser-teams.js; Core docs/ARCHITECTURE.md 15.5): make it, store the file, upload it, say it, and
// save the home vault last. The home vault remembers the newest list it saw and refuses older files, so a list that is
// nowhere else would lock this person out. The service worker is stopped after every single step of each story, then a
// new one starts. The stand-in core follows the real one's rules about lists: a due change is made by a save, a merge or
// pqMaintain and never while the vault can't be uploaded or the server lets this account change no members, and the home
// vault remembers only lists the server had (downloaded, merged, or named by `uploaded`). Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTeams, pqAccounts } from '../src/background/teams/browser-teams.js';
import { memoryCloudState } from '../src/background/teams/browser-teams.js';
import { memoryStore, memoryTeamsStore } from '../src/background/teams/teams-store.js';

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
 * One server and any number of browsers. A file is `{ epoch, by, left, items, people, out }`: the members list's number and
 * maker, whether somebody who left still has the key (a manager's device then has to make a new list), who was added, and
 * whether this account is no longer a manager in it. `w.manage`: what the server says about this account (`whoami`).
 */
function world({ left = true, resistant = true, unsigned = [], unusable = [], lost = [] } = {}) {
  const w = { server: { file: pack({ epoch: 5, by: 'mallory', left, items: ['old'] }), rev: 1 }, uploads: [], planLive: true, mode: null };
  w.newer = (a, b) => a.epoch > b.epoch || (a.epoch === b.epoch && a.by > b.by);

  w.browser = (name) => {
    const b = { name, home: { list: { epoch: 0, by: '' } }, store: memoryTeamsStore(), cloud: memoryCloudState(), seen: {}, online: true,
      kept: memoryStore('id'), taken: [], steps: 0, stopAt: Infinity, storeFails: false, keyFails: false, maintains: [],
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
        if (b.noOpen && Buffer.compare(b.noOpen, file) === 0) throw new Error('share.members_invalid');
        const { local, ...v } = unpack(file);
        // The newest list the server had; this browser's own file says so when that isn't the file's.
        let published = local?.published || listOf(v);
        if (old !== w.newer(trust, v)) throw new Error(old ? 'not needed' : b.refusal);
        if (!old && w.newer(published, trust)) trust = published;
        let uploads = true;
        let members = true;
        let sent = null;
        let notice = null;
        const change = () => {
          if (!v.left || !uploads || !members || old) return false;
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
        const info = () => ({ vault_id: 'v-team', org: 'org-demo', account: 'acc-demo', role: v.out ? 'edit' : 'manage', anchored: true, quantum_resistant: resistant,
          epoch: v.epoch, key_epoch: v.epoch, signed_by: v.by === name ? 'acc-demo' : v.by, key_change_due: v.left, old_copy: old,
          members: [{ account: 'acc-demo', role: 'manage' }, ...(v.people || []).map((account) => ({ account, role: 'edit', fingerprint: `fp-${account}` })), ...unsigned.map((account) => ({ account, role: 'edit', unsigned_key: true })),
            ...unusable.map((account) => ({ account, role: 'edit', waiting: true, unusable_key: true }))] });
        const readOnly = () => { if (old) throw new Error('share.old_copy'); };
        let flagged = false;
        const asked = [];
        // The server is known not to take the list made here, or a manager who left has the key and another one can replace it.
        const refused = () => !members && (w.newer(v, published) || (v.left && !v.out && b.anotherManager));
        return {
          info: () => ok(info()),
          summaries: () => ok({ vault_id: 'v-team', role: 'manage', can_edit: !old, can_reveal: true,
            summaries: [...v.items].map((id) => ({ id, title: id, kind: 'login', username: '' })) }),
          item: (id) => JSON.stringify({ id, title: id, username: 'demo', password: 'demo-pass', urls: [] }),
          takeNotice: () => ok(take()),
          setUploadAllowed: (on) => { assert.ok(flagged, 'setMembersAllowed comes first'); uploads = on; },
          setMembersAllowed: (on) => { flagged = true; members = on; },
          changeMembers: (json) => {
            const answer = (key) => JSON.stringify({ error: { code: 'invalid_params', message: key } });
            if (!members) return answer('share.members_not_allowed');
            if (!uploads) return answer('share.no_upload');
            const added = JSON.parse(json).map((c) => c.keys.account);
            Object.assign(v, { epoch: v.epoch + 1, by: name, left: false, people: [...(v.people || []), ...added] });
            asked.push(...added);
            return ok(info());
          },
          takeUnsentEdits: (f) => {
            b.taken.push(f);
            const { items } = unpack(f);
            const lacks = [...items].filter((i) => !v.items.has(i));
            if (lacks.length && b.takes) return ok({ result: b.takes, keep: true, dirty: false });
            for (const i of lacks) v.items.add(i);
            return ok({ result: lacks.length ? 'taken' : 'none', keep: false, dirty: lacks.length > 0 });
          },
          pqMaintain: (json) => { b.maintains.push(JSON.parse(json)); return ok({ changed: change() }); },
          save: () => { readOnly(); change(); return pack({ ...v, local: { published } }); },
          uploadCopy: () => {
            readOnly();
            if (b.uploadCopyFails) throw new Error(b.uploadCopyFails);
            if (refused()) throw new Error('server.members_manager_only');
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
            const before = JSON.stringify([...v.items].sort());
            for (const i of theirs.items) v.items.add(i);
            // The list made here is given up when the server takes none from this account, which doesn't manage it any more.
            const undone = !members && w.newer(v, published) && theirs.out;
            if (undone) notice = { ...(asked.length ? { dropped: asked.splice(0).map((account) => ({ op: 'add', account })) } : { own_key_change_undone: true }) };
            if (undone || w.newer(theirs, v)) Object.assign(v, { epoch: theirs.epoch, by: theirs.by, left: theirs.left, out: theirs.out, people: theirs.people });
            publish(listOf(theirs));
            const made = change();
            return ok({ dirty: made || before !== JSON.stringify([...v.items].sort()), notice: take() });
          },
          upsert: (text) => { readOnly(); const m = /"(new-\d)"/.exec(text); if (m) v.items.add(m[1]); return ok({ id: 'i1' }); },
          confirmOldCopy: (confirm, items, remove, directory) => {
            b.confirmed = { confirm, items, remove: JSON.parse(remove), directory: JSON.parse(directory) };
            if (confirm !== `c${v.epoch}-${trust.epoch}`) throw new Error('share.old_copy_changed');
            if (!uploads) throw new Error('share.no_upload');
            if (!members) throw new Error('share.members_not_allowed');
            old = false;
            published = trust;
            Object.assign(v, { epoch: trust.epoch + 1, by: name, left: false });
            return ok(info());
          },
        };
      };
      const openShared = (file) => openVault(file);
      const oldCopyPreview = (file) => {
        if (b.noOpen && Buffer.compare(b.noOpen, file) === 0) throw new Error('share.members_invalid');
        const v = unpack(file);
        if (!w.newer(trust, v)) throw new Error('share.old_copy_not_needed');
        return ok({ signed_by: v.by, signer_fingerprint: 'FP-BOB', signer_status: { status: 'pinned' }, accepted_before: true, lists_behind: trust.epoch - v.epoch,
          key_replaced_since: true, written_at: 1, role: 'manage', can_confirm: 'yes', pins: [{ account: 'acc-bob', status: 'pinned' }], changes: [],
          members: [{ account: 'acc-demo', role: 'manage' }, { account: 'acc-bob', role: 'edit' }, { account: 'acc-eve', role: 'edit' }],
          confirm: `c${v.epoch}-${trust.epoch}`, ...b.preview });
      };
      const agent = { ensureKeyset: () => ok({ fingerprint: 'fp-demo', public_keys: {} }), openShared, ...(b.noOldCopies ? {} : { oldCopyPreview, openOldCopy: (file) => openVault(file, true) }),
        homeSummaries: () => ok({ vault_id: 'home', can_edit: true, can_reveal: true, summaries: [] }),
        pinContact: () => ok({}), contactPinStatus: () => ok({ status: 'pinned' }), unpinnedChanges: () => ok([]) };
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
          cloudDevice: async () => ({ server_url: 'https://cloud.example.test', user: 'demo', token: 'demo-token', shared: w.unshared ? [] : [{ ...SHARED }] }),
          confirmations: async () => ({ pending: w.pending || [] }), orgVaults: async () => ({ vaults: [{ vault_id: 'v-team', people: [{ account_id: 'acc-bob', role: 'edit' }] }] }),
          confirm: async (...a) => { (w.confirmed ||= []).push(a); }, putKeys: async () => ({}), features: async () => ({ kem_keys: true }), secondPassword: async () => {},
          me: async () => {
            if (!b.online) throw failure('network');
            w.planAsked = (w.planAsked || 0) + 1;
            return { id: 'acc-demo', entitlements: { orgs: [{ id: 'org-demo', kind: 'team', role: 'member', cloud: w.planLive }] } };
          },
          members: async () => ({ members: [{ account_id: 'acc-bob', email: 'bob@example.com' }, { account_id: 'acc-victor', email: 'victor@example.com' }] }),
          personKeys: async (org, account) => ({ keys: { account, enc_pub: `fp-${account}`, kem_pub: 'kem', sig2: 's' } }),
        },
        files: {
          whoami: async () => {
            if (!b.online || w.noWhoami) throw failure('network');
            w.whoamis = (w.whoamis || 0) + 1;
            return { vaults: [{ path: SHARED.vault_path, role: 'editor', writable: w.writable !== false, ...(w.manage === undefined ? {} : { manage: w.manage }) }] };
          },
          download: async (device, path, etag) => {
            if (!b.online) throw failure('network');
            (w.gets ||= []).push(etag);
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
            const [had, has] = [unpack(w.server.file), unpack(file)];
            if ((w.refuses ?? w.manage === false) && (had.epoch !== has.epoch || had.by !== has.by)) throw failure('members_manager_only');
            await step(async () => { w.server = { file, rev: w.server.rev + 1 }; w.uploads.push(name); });
            if (b.answerLost) { b.answerLost = false; throw failure('network'); }
            return { etag: `e${w.server.rev}` };
          },
        },
        sends: {},
        store: { ...b.store, put: async (rec) => { if (b.storeFails) throw new Error('disk full'); return step(() => b.store.put(rec)); } },
        keptStore: { ...b.kept, put: async (rec) => { if (b.keepFails) throw new Error('disk full'); return step(() => b.kept.put(rec)); } },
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

// What the server says about managing the vault (`whoami`), and edits in a stored file that doesn't open any more --------

const list = (over) => pack({ epoch: 5, by: 'mallory', left: false, items: ['old'], ...over });
const noticeOf = async (teams, kind) => (await teams.model()).browser.notices.find((n) => n.kind === kind);

test('whoami: only a plain false keeps the members as they are; it stays until the next answer, also after a restart', async () => {
  for (const manage of [undefined, true]) {
    const w = mine();
    w.manage = manage;
    await w.me.worker().refresh({ force: true });
    assert.equal(unpack(w.server.file).epoch, 6, `manage: ${manage}`);
  }
  const w = mine();
  w.manage = false;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.deepEqual([w.uploads, w.puts, w.me.maintains], [[], undefined, []], 'no list is made');
  await add(teams, 'new-1');
  assert.deepEqual([unpack(w.server.file).epoch, unpack(w.server.file).items.has('new-1')], [5, true], 'items go up as always');
  w.noWhoami = true;
  const again = w.me.worker();
  await again.ensureOpen();
  await add(again, 'new-2');
  await again.refresh({ force: true });
  assert.deepEqual([unpack(w.server.file).epoch, w.uploads.length], [5, 2], 'without an answer the last one counts');
  w.noWhoami = false;
  w.manage = true;
  await settled(w, ['old', 'new-1', 'new-2'], 'a manager again');
});

test('manage changes from true to false: the server\'s copy is merged once, although it is the same one', async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  w.manage = false;
  w.gets = [];
  await teams.refresh({ force: true });
  await teams.refresh({ force: true });
  assert.deepEqual(w.gets, [null, 'e1']);
});

test('the server refuses a members list: its copy is merged, one more upload takes the items along, and what was undone is said', async () => {
  const w = mine();
  w.server = { file: list({ left: true }), rev: 1 };
  const teams = w.me.worker();
  w.refuses = true;
  // Between the open and the upload another manager took the role away.
  w.me.beforeUpload = async () => { w.me.beforeUpload = null; w.server = { file: list({ epoch: 6, by: 'bob', out: true, items: ['old', 'theirs'] }), rev: 1 }; };
  w.gets = [];
  await teams.refresh({ force: true });
  assert.equal(w.puts, 2);
  assert.deepEqual(w.gets, [null, null], 'fetched again without a condition');
  const server = unpack(w.server.file);
  assert.deepEqual([server.epoch, server.by], [6, 'bob']);
  const kinds = await kindsOf(teams);
  assert.deepEqual([kinds.includes('key_undone'), kinds.includes('rotated')], [true, false]);
  assert.equal((await vaultOf(teams)).error, null);
  w.noWhoami = true;
  await teams.refresh({ force: true });
  assert.equal((await kindsOf(teams)).filter((k) => k === 'key_undone').length, 1, 'once');
  // Remembered until the next whoami, also by a new worker: a manager left once more, and no list is made here.
  w.server = { file: list({ epoch: 9, by: 'bob', left: true, items: ['old', 'theirs'] }), rev: 20 };
  const again = w.me.worker();
  await again.refresh({ force: true });
  assert.equal(w.puts, 2, 'nothing to refuse');
  await add(again, 'new-1');
  assert.deepEqual([w.puts, unpack(w.server.file).epoch, unpack(w.server.file).items.has('new-1')], [3, 9, true]);
});

test('never a third upload in one sync, however the server answers after its refusal', async () => {
  for (const second of ['conflict', 'members_manager_only']) {
    const w = mine();
    const teams = w.me.worker();
    w.me.beforeUpload = async () => {
      if (w.puts === 1) { w.refuses = true; w.server = { file: list({ epoch: 6, by: 'bob', out: true }), rev: 1 }; return; }
      w.refuses = false;
      if (second === 'conflict') w.server = { ...w.server, rev: w.server.rev + 1 };
      else throw failure('members_manager_only');
    };
    await teams.refresh({ force: true });
    assert.equal(w.puts, 2, second);
    assert.equal((await w.me.store.all())[0].dirty, true, second);
  }
});

test('changes that wait for a manager\'s app: said as waiting, never offered to the server, and the server\'s copy is still merged', () => byKey(async () => {
  const w = mine();
  w.manage = false;
  w.me.anotherManager = true;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  await add(teams, 'new-1');
  for (const t of [teams, w.me.worker()]) {
    await t.refresh({ force: true });
    const v = await vaultOf(t);
    assert.deepEqual([v.error.code, v.open, v.can_edit], ['members_manager_only', true, true]);
    const res = await t.syncNow();
    assert.deepEqual([res.synced, res.failed, res.waiting], [0, [], [{ vault: 'Demo Team', code: 'members_manager_only' }]]);
  }
  assert.equal(w.puts, undefined);
  assert.equal((await w.me.store.all())[0].dirty, true);
  // A manager's app replaced the key.
  w.server = { file: list({ epoch: 6, by: 'bob', items: ['old', 'theirs'] }), rev: 2 };
  await settled(w, ['old', 'theirs', 'new-1'], 'over');
}));

test('stopped after any step of a refused members list: no change is lost and the vault opens', async () => {
  await atEveryStep(mine, async (w) => {
    w.me.beforeUpload = async () => { w.me.beforeUpload = null; w.refuses = true; w.server = { file: list({ epoch: 6, by: 'bob', out: true, items: ['old', 'theirs'] }), rev: 1 }; };
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    await add(teams, 'new-1');
    w.saved = true;
  }, (w, when) => { w.refuses = true; w.manage = false; if (unpack(w.server.file).left) w.server = { file: list({ epoch: 6, by: 'bob', out: true }), rev: 2 }; return settled(w, w.saved ? ['old', 'new-1'] : ['old'], when); });
});

test('the core makes no file for the server: the reason reaches the user, with the change kept here', () => byKey(async () => {
  const w = mine({ left: false });
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  for (const [message, code] of [['server.members_manager_only', 'members_manager_only'], ['share.no_upload', 'no_upload']]) {
    w.me.uploadCopyFails = message;
    await add(teams, 'new-1');
    assert.equal((await vaultOf(teams)).error.code, code);
    assert.deepEqual((await teams.syncNow()).waiting, [{ vault: 'Demo Team', code }]);
    assert.equal((await w.me.store.all())[0].dirty, true);
  }
  assert.equal(w.puts, undefined);
  w.me.uploadCopyFails = '';
  await add(teams, 'new-2');
  assert.deepEqual([(await vaultOf(teams)).error, [...unpack(w.server.file).items].sort()], [null, ['new-1', 'new-2', 'old']]);
}));

test('giving somebody access while the server lets this account change no members: nobody is recorded as confirmed', () => byKey(async () => {
  const bob = { account_id: 'acc-bob', email: 'bob@example.com', fingerprint: 'fp-ada', keys: { account: 'acc-bob' }, vaults: ['v-team'] };
  const start = async () => {
    const w = mine({ left: false });
    w.pending = [bob];
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    return { w, teams };
  };
  const confirm = (teams) => teams.confirm('org-demo', 'acc-bob', 'fp-ada');
  const works = await start();
  await confirm(works.teams);
  assert.deepEqual([works.w.confirmed.length, unpack(works.w.server.file).people], [1, ['acc-bob']]);

  // Known before: not offered, and refused when it is asked for all the same.
  const known = await start();
  known.w.manage = false;
  const model = await known.teams.refresh({ force: true });
  assert.deepEqual([model.browser.confirm, model.teams.to_confirm], [[], 0]);
  await assert.rejects(confirm(known.teams), { code: 'members_not_allowed' });
  assert.equal(known.w.puts, undefined);

  // Found out by the upload, the server's list without the role: the change is dropped and said.
  const late = await start();
  late.w.refuses = true;
  late.w.server = { file: list({ epoch: 6, by: 'bob', out: true }), rev: 1 };
  await assert.rejects(confirm(late.teams), { code: 'members_not_allowed' });
  assert.equal((await noticeOf(late.teams, 'dropped')).count, 1);

  // The list still has this account as a manager: the change waits here.
  const waits = await start();
  waits.w.refuses = true;
  await assert.rejects(confirm(waits.teams), { code: 'members_manager_only' });
  assert.equal(waits.w.puts, 1);
  for (const x of [known, late, waits]) assert.equal(x.w.confirmed, undefined);
}));

/** A stored file with an unsent change, which another device's newer members list keeps from opening. */
async function overtaken(items = ['old', 'new-1'], over = {}) {
  const w = mine({ left: false });
  w.me.home = { list: { epoch: 8, by: 'bob' } };
  w.server = { file: list({ epoch: 8, by: 'bob', items: ['old', 'theirs'] }), rev: 8 };
  w.mine = list({ items });
  await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: w.mine, etag: 'e1', dirty: true, own: true, entry: SHARED, ...over });
  return w;
}

test('a stored file that doesn\'t open any more: its unsent changes go into the copy that takes its place, whatever step is the last', async () => {
  const w = await overtaken();
  await w.me.worker().refresh({ force: true });
  assert.deepEqual([...unpack(w.server.file).items].sort(), ['new-1', 'old', 'theirs']);
  assert.equal((await w.me.kept.all()).length, 0);
  let n = 1;
  for (; n < 30; n++) {
    const x = await overtaken();
    const stopped = await until(x.me, n, () => x.me.worker().refresh({ force: true }));
    await settled(x, ['old', 'theirs', 'new-1'], `step ${n}`);
    if (!stopped) break;
  }
  assert.ok(n > 2 && n < 30);
});

test('unsent changes that can\'t be added: the file is kept beside the vault once, said until dismissed, and tried again when the vault opens', async () => {
  const w = await overtaken();
  w.me.takes = 'unproven';
  // Stopped right after the file was kept: it isn't kept twice.
  await until(w.me, 1, () => w.me.worker().refresh({ force: true }));
  assert.deepEqual([(await w.me.kept.all()).length, (await w.me.store.all())[0].dirty], [1, true]);
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const [kept, ...more] = await w.me.kept.all();
  assert.deepEqual([kept.file, kept.vault_id, more.length], [w.mine, 'v-team', 0]);
  assert.deepEqual([(await vaultOf(teams)).open, (await w.me.store.all())[0].dirty], [true, false]);
  const n = await noticeOf(w.me.worker(), 'edits_kept').catch(() => null) || await noticeOf(teams, 'edits_kept');
  assert.equal(n.name, 'Demo Team');
  assert.equal(await teams.sendUnsent(), 1, 'said before a sign-out too');
  await teams.dismiss([n.id]);
  assert.equal(await noticeOf(teams, 'edits_kept'), undefined);
  assert.equal((await w.me.kept.all()).length, 1, 'dismissed, not deleted');

  // The session ends by itself, or the app signs this browser out: the file stays.
  await teams.signedOut({ keepUnsent: true });
  await teams.signedOut();
  assert.equal((await w.me.kept.all()).length, 1);

  w.me.takes = '';
  const again = w.me.worker();
  await again.refresh({ force: true });
  assert.ok(unpack(w.server.file).items.has('new-1'));
  assert.equal((await w.me.kept.all()).length, 0, 'taken and stored');

  w.me.takes = 'unproven';
  await w.me.kept.put({ ...kept, file: list({ items: ['new-3'] }) });
  const last = w.me.worker();
  await last.refresh({ force: true });
  assert.equal((await w.me.kept.all()).length, 1);
  await last.signedOut({ dropKept: true });
  assert.equal((await w.me.kept.all()).length, 0, 'signed out by the user, who was asked');
});

test('every file with changes that can\'t be added is kept, however many, and none of them goes with the vault', async () => {
  const w = await overtaken();
  w.me.takes = 'unproven';
  for (let i = 0; i < 7; i++) {
    await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: list({ items: ['old', `new-${i}`] }), etag: 'e1', dirty: true, own: true, entry: SHARED });
    await w.me.worker().refresh({ force: true });
  }
  assert.equal((await w.me.kept.all()).length, 7);
  w.unshared = true;
  await w.me.worker().refresh({ force: true });
  assert.deepEqual([(await w.me.store.all()).length, (await w.me.kept.all()).length], [0, 7]);
});

test('the file can\'t be kept (a full disk): it isn\'t replaced', async () => {
  const w = await overtaken();
  w.me.takes = 'unproven';
  w.me.keepFails = true;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  assert.deepEqual((await w.me.store.all())[0].file, w.mine);
  assert.equal((await vaultOf(teams)).open, false);
  w.me.keepFails = false;
  await teams.refresh({ force: true });
  assert.deepEqual([(await w.me.kept.all()).length, (await vaultOf(teams)).open], [1, true]);
});

test('a new key from the downloaded older copy: unsent changes in the file it replaces are taken along, or that file is kept', () => byKey(async () => {
  for (const takes of ['', 'unproven']) {
    const w = lockedOut();
    // The file here can't be shown at all, so the download is the one that is confirmed.
    const unreadable = pack({ epoch: 60, by: 'zoe', left: false, items: ['old', 'new-1'] });
    await w.me.store.put({ path: SHARED.vault_path, vault_id: 'v-team', account: 'acc-demo', file: unreadable, etag: 'e0', dirty: true, own: true, entry: SHARED });
    w.me.noOpen = unreadable;
    w.me.takes = takes;
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    const copy = await teams.oldCopy('v-team');
    assert.equal(copy.confirm, 'c5-50', 'the download');
    assert.equal((await teams.confirmOldCopy('v-team', { confirm: copy.confirm, itemsMayBeChanged: true })).uploaded, true);
    assert.equal(unpack(w.server.file).items.has('new-1'), !takes);
    assert.deepEqual((await w.me.kept.all()).map((k) => k.file), takes ? [unreadable] : []);
  }
}));

test('an older copy, while the server lets this account change no members: shown and opened, but no new key', () => byKey(async () => {
  const w = lockedOut();
  w.manage = false;
  const teams = w.me.worker();
  await teams.refresh({ force: true });
  const { can_confirm, confirm } = await teams.oldCopy('v-team');
  assert.equal(can_confirm, 'no');
  await assert.rejects(teams.confirmOldCopy('v-team', { confirm, itemsMayBeChanged: true }), { code: 'read_only_member' });
  assert.equal(w.me.confirmed, undefined);

  const late = lockedOut();
  late.refuses = true;
  const t = late.me.worker();
  await t.refresh({ force: true });
  const copy = await t.oldCopy('v-team');
  assert.deepEqual(await t.confirmOldCopy('v-team', { confirm: copy.confirm, itemsMayBeChanged: true }), { uploaded: false, code: 'members_manager_only' });
}));

test('a manager the server takes no members list from: the own role shown is what it can still do', () => byKey(async () => {
  for (const [manage, writable, shown] of [[true, true, 'manage'], [false, true, 'edit'], [false, false, 'view']]) {
    const w = lockedOut();
    Object.assign(w, { manage, writable });
    const teams = w.me.worker();
    await teams.refresh({ force: true });
    const said = async (t) => (await t.oldCopy('v-team')).members.map((m) => [m.role, m.shown_role]);
    const expected = [['manage', shown], ['edit', undefined], ['edit', undefined]];
    assert.deepEqual(await said(teams), expected);
    assert.equal((await vaultOf(teams)).shown_role, (await vaultOf(teams)).role === 'manage' ? shown : (await vaultOf(teams)).role);
    // A new worker without an answer from the server keeps the last one.
    w.noWhoami = true;
    const again = w.me.worker();
    await again.refresh({ force: true });
    assert.deepEqual(await said(again), expected);
  }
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
