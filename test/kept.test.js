// Unsaved forms and generated passwords of the vault in this browser: background/local/kept.js on the real LocalBackend, how the
// sealed file is stored with the vault file, and what clears it. The real WebAssembly is in local-wasm.test.js. Demo data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keptVault, MASTER } from './helpers/kept.js';
import { sessionArea } from './helpers/session-area.js';
import { memoryVaultStore } from '../src/background/local/vault-store.js';
import { BAD_DRAFTS_MS } from '../src/background/local/local-backend.js';
import { REOPEN_MS, TAB_FORMS_KEY } from '../src/background/local/kept.js';
import { UNSAVED_KEY } from '../src/background/local/session.js';

const LOGINS = [{ id: 'r1', title: 'Router', username: 'admin', password: 'demo-1', url: 'https://router.example/' }];
const SITE = 'https://shop.example';
const fresh = (mine, more = {}) => ({ id: '', vault: '', item_id: '', kind: 'login', title: mine.title || '', base: {}, mine, ...more });
const edit = (base, mine, more = {}) => fresh(mine, { item_id: 'r1', title: 'Router', base, ...more });
const put = (w, form, draft, tabId = 1) => w.call('popup.draft-put', { form, tabId, origin: SITE, draft });
const listed = (w, tabId = 1, origin = SITE) => w.call('popup.draft-list', { tabId, origin });
const code = (c) => (err) => err.code === c;

/** A store that refuses writes while `on`, and counts the transactions. */
function flaky() {
  const inner = memoryVaultStore();
  const f = { on: false, saves: [] };
  return { f, inner, store: { ...inner, save: async (...a) => {
    if (f.on) throw new Error('QuotaExceededError');
    f.saves.push({ file: !!a[1], drafts: Object.keys(a[4] || {}) });
    return inner.save(...a);
  } } };
}

test('one form is one draft, however often it is put; undone, saved or discarded it is gone', async () => {
  const w = await keptVault();
  // Two at once, before the first has its answer.
  const [a, b] = await Promise.all([put(w, 'f1', fresh({ title: 'S' })), put(w, 'f1', fresh({ title: 'Shop' }))]);
  assert.equal(a.id, b.id);
  assert.deepEqual((await listed(w)).drafts.map((d) => [d.title, d.kind, d.item_id]), [['Shop', 'login', '']]);
  assert.equal((await put(w, 'f1', fresh({ title: '' }))).id, null);
  assert.deepEqual((await listed(w)).drafts, []);

  await put(w, 'f2', fresh({ title: 'Again' }));
  await w.call('popup.draft-discard', { form: 'f2' });
  assert.equal((await put(w, 'f2', fresh({ title: 'Late' }))).id, null, 'a late put brings nothing back');
  const all = await listed(w);
  assert.deepEqual([all.drafts, all.here], [[], '']);
});

test('the form of a tab: only there, at its site, for 10 minutes, and never an existing item', async () => {
  let clock = 1_800_000_000_000;
  const w = await keptVault({ logins: LOGINS, now: () => clock });
  const { id } = await put(w, 'f1', fresh({ title: 'Shop' }), 5);
  assert.equal((await listed(w, 5)).here, id);
  assert.equal((await listed(w, 6)).here, '');
  assert.equal((await listed(w, 5, 'https://other.example')).here, '');
  assert.ok(!JSON.stringify(w.area.data[TAB_FORMS_KEY]).includes('Shop'), 'the session has no more than the draft\'s id');
  clock += REOPEN_MS;
  assert.equal((await listed(w, 5)).here, '');
  await put(w, 'f2', edit({ notes: '' }, { notes: 'attic' }), 5);
  assert.equal((await listed(w, 5)).here, '');

  await put(w, 'f1', fresh({ title: 'Shop 2' }), 5);
  assert.equal((await listed(w, 5)).here, id);
  await w.kept.tabClosed(5);
  assert.equal((await listed(w, 5)).here, '');
  assert.equal((await listed(w, 5)).drafts.length, 2, 'the drafts themselves stay');
  await put(w, 'f1', fresh({ title: 'Shop 3' }), 5);
  await w.kept.forgetTabs();
  assert.equal((await listed(w, 5)).here, '');
});

test('locked: nothing is listed, put or opened', async () => {
  const w = await keptVault({ logins: LOGINS });
  const { id } = await put(w, 'f1', fresh({ title: 'Shop' }));
  await w.used('Gen-Lost-22', SITE);
  await w.local.lock();
  assert.deepEqual(await listed(w), { locked: true, drafts: [], here: id });
  assert.deepEqual(await w.call('popup.generated-list'), { generated: [] });
  for (const [type, payload] of [['popup.draft-put', { form: 'f1', draft: fresh({ title: 'x' }) }], ['popup.draft-open', { id }], ['popup.generated-password', { id }]]) {
    await assert.rejects(w.call(type, payload), code('locked'), type);
  }
});

test('Confirm each fill: showing a password and opening a draft with its item ask once, the lists never', async () => {
  const w = await keptVault({ logins: LOGINS, verify: true });
  const { id } = await put(w, 'f1', edit({ password: 'demo-1' }, { password: 'demo-2' }));
  await w.used('Gen-Lost-22', `${SITE}/join`);
  await listed(w);
  const [g] = (await w.call('popup.generated-list')).generated;
  assert.equal(w.asked, 0);
  assert.equal('password' in g, false);
  const got = await w.call('popup.draft-open', { id });
  assert.deepEqual([got.item.password, got.draft.mine.password, w.asked], ['demo-1', 'demo-2', 1]);
  assert.equal((await w.call('popup.generated-password', { id: g.id })).password, 'Gen-Lost-22');
  assert.equal(w.asked, 2);
  await assert.rejects(w.local.keptCall('generatedPassword', [g.id]), code('verification_required'));
});

test('bad input is refused', async () => {
  const w = await keptVault();
  for (const draft of [null, [], {}, { ...fresh({}), mine: 'x' }, { ...fresh({}), base: [] }, fresh({ notes: 'x'.repeat(1024 * 1024) })]) {
    await assert.rejects(put(w, 'f', draft), code('invalid_params'));
  }
  for (const id of ['', 7, 'x'.repeat(129)]) await assert.rejects(w.call('popup.draft-open', { id }), code('invalid_params'));
  await assert.rejects(w.call('popup.draft-open', { id: 'none' }), code('not_found'));
});

test('an item in a shared vault: its draft and "Saved in" go through that open vault', async () => {
  const shared = { team: [{ id: 't1', title: 'Team router', password: 'Gen-Team-1' }] };
  const w = await keptVault({ shared });
  await put(w, 'f1', edit({ notes: '' }, { notes: 'x' }, { item_id: 't1', vault: 'team', title: 'Team router' }));
  await put(w, 'f2', edit({ notes: '' }, { notes: 'y' }, { item_id: 't9', vault: 'gone', title: 'Lost' }));
  assert.deepEqual((await listed(w)).drafts.map((d) => [d.vault, d.item_id]), [['team', 't1']]);
  await w.used('Gen-Team-1', SITE);
  assert.equal((await w.call('popup.generated-list')).generated[0].saved_in.title, 'Team router');
});

test('stored in one transaction with the vault file, or alone when only the drafts changed', async () => {
  const { f, store } = flaky();
  const w = await keptVault({ store });
  f.saves.length = 0;
  await put(w, 'f1', fresh({ title: 'Shop' }));
  assert.deepEqual(f.saves, [{ file: false, drafts: ['file'] }]);
  const rec = await store.load();
  assert.ok(rec.drafts.length && rec.file.length);
  await w.local.withAgent(async (agent) => { agent._write(); agent._keep(); });
  assert.deepEqual(f.saves[1], { file: true, drafts: ['file'] });
  // A restarted service worker, the key still in the session.
  w.remake();
  assert.equal((await listed(w)).drafts[0].title, 'Shop');
  await w.call('popup.draft-discard', { id: (await listed(w)).drafts[0].id });
  assert.equal((await store.load()).drafts, null, 'nothing left: the file goes');
});

test('IndexedDB refuses: the drafts wait in the session and are stored by the next worker', async () => {
  const { f, inner, store } = flaky();
  const w = await keptVault({ store });
  f.on = true;
  await put(w, 'f1', fresh({ title: 'Shop' }));
  assert.equal((await inner.load()).drafts ?? null, null);
  assert.ok(w.area.data[UNSAVED_KEY].drafts.file);
  w.remake();
  f.on = false;
  assert.equal((await listed(w)).drafts[0].title, 'Shop');
  await w.local.info();
  assert.ok((await inner.load()).drafts.length);
  assert.equal(w.area.data[UNSAVED_KEY], undefined);
});

test('a drafts file that can\'t be read is put aside for 30 days, or until the sign-out', async () => {
  let clock = 1_800_000_000_000;
  const store = memoryVaultStore();
  const w = await keptVault({ store, now: () => clock });
  const { vaultId } = await store.load().then((r) => ({ vaultId: r.id }));
  const damaged = new TextEncoder().encode('damaged');
  const reopen = async () => { w.remake(); await w.local.lock(); await w.local.unlock(MASTER); await w.local.info(); return store.load(); };
  await store.save(vaultId, null, clock, {}, { file: damaged });
  let rec = await reopen();
  assert.deepEqual([rec.drafts, [...rec.draftsBad.file], rec.draftsBad.at], [null, [...damaged], clock]);
  await put(w, 'f1', fresh({ title: 'New' }));
  rec = await reopen();
  assert.ok(rec.draftsBad, 'a new draft doesn\'t replace it');
  assert.equal((await listed(w)).drafts[0].title, 'New');
  clock += BAD_DRAFTS_MS;
  assert.equal((await reopen()).draftsBad, null);

  await store.save(vaultId, null, clock, {}, { bad: damaged });
  await w.local.forgetBadDrafts();
  rec = await store.load();
  assert.equal(rec.draftsBad, null);
  assert.ok(rec.drafts.length, 'the readable one stays with its vault');
});

test('deleting the vault deletes its drafts, and none of them come back', async () => {
  const store = memoryVaultStore();
  const area = sessionArea();
  const w = await keptVault({ store, area });
  await put(w, 'f1', fresh({ title: 'Shop' }));
  const { id } = await store.load();
  await w.local.deleteVault(MASTER);
  assert.equal(await store.load(), null);
  await store.save(id, null, Date.now(), {}, { file: new Uint8Array([1]) });
  assert.equal(await store.load(), null, 'drafts alone make no vault');
  assert.ok(!JSON.stringify(area.data).includes('drafts'));
});
