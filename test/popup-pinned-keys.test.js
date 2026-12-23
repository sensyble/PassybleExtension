// Pinned contact keys in the popup's "Shared with me" area, browser mode (real popup.html + popup.js in jsdom): an
// unverified signer shows its fingerprint, a changed signer is a loud warning listed first. Demo data only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const messages = [];
let reply = () => ({ ok: true, result: null });
let instance = 0;

const ok = (result) => ({ ok: true, result });

const HOME = { id: 'home', name: '', home: true, kind: 'personal', role: null, can_edit: true, can_reveal: true };
const STATE = { url: 'https://example.com/login', supported: true, locked: false, pending_otp: null, items: [],
  can_edit: true, can_notes: true, can_search: true, can_vaults: true, vaults: [HOME], browser: true, local_only: true };
const vault = (id, name, signer) => ({ id, name, home: false, kind: 'org', role: 'edit', can_edit: true, can_reveal: true,
  items: 0, open: true, error: null, signer });
const SIGNER = (status, fingerprint, extra = {}) => ({ status, account: 'acc-alice', fingerprint, ...extra });

function model({ vaults = [], confirm = [] } = {}) {
  return { vaults: [{ ...HOME, items: 0, open: true, error: null }, ...vaults],
    teams: { invites: 0, to_confirm: confirm.length, notices: 0 },
    browser: { status: 'ready', orgs: [], held: [], confirm, password_rule: null } };
}

function agent(teams, over = {}) {
  return (msg) => {
    if (over[msg.type]) return over[msg.type](msg);
    switch (msg.type) {
      case 'popup.state': return ok(STATE);
      case 'teams.model': return ok(teams);
      default: return ok(null);
    }
  };
}

async function openPopup() {
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://extension.test/', pretendToBeVisual: true });
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'KeyboardEvent']) globalThis[k] = dom.window[k];
  globalThis.window = { close: () => {} };
  messages.length = 0;
  await import(`../src/popup/popup.js?instance=${++instance}`);
  await flush();
  return (id) => dom.window.document.getElementById(id);
}

const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const sent = (type) => messages.filter((m) => m.type === type);

before(() => {
  globalThis.chrome = {
    runtime: {
      id: 'pass-ext',
      getURL: (p) => `chrome-extension://pass-ext/${p}`,
      sendMessage: async (msg) => { messages.push(msg); return reply(msg); },
      onMessage: { addListener: () => {} },
      openOptionsPage: () => {},
    },
    tabs: { query: async () => [{ id: 1, windowId: 7, url: 'https://example.com/login' }], create: async () => ({ id: 9 }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), set: async () => {} } },
  };
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { const t = realSetInterval(fn, ms); t.unref?.(); return t; };
});

test('signers: not verified yet with the fingerprint and It matches, changed first and loud, verified vaults show nothing', async () => {
  reply = agent(model({ vaults: [
    vault('v-new', 'Demo Team', SIGNER('not_pinned', 'AAAA-5555')),
    vault('v-ok', 'Demo Family', SIGNER('pinned', 'AAAA-5555')),
    vault('v-swapped', 'Demo Ops', SIGNER('changed', 'MMMM-9999', { pinned_fingerprint: 'AAAA-5555' })),
  ] }), { 'teams.verify-signer': () => ok({ vault: 'v-new', signer: { status: 'pinned' } }) });
  const $ = await openPopup();
  const rows = [...$('teams-signers').querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.dataset.vault), ['v-swapped', 'v-new'], 'the changed one first, the verified one not at all');

  const [changed, fresh] = rows;
  assert.equal(changed.getAttribute('role'), 'alert');
  assert.ok(changed.classList.contains('warn'));
  assert.equal(changed.querySelector('.title').textContent, "Demo Ops: the manager's keys changed");
  assert.match(changed.querySelector('.sub').textContent, /not the keys you verified/);
  assert.equal(changed.querySelector('.fingerprint').textContent, 'MMMM-9999');

  assert.equal(fresh.getAttribute('role'), null);
  assert.equal(fresh.querySelector('.title').textContent, 'Demo Team is not verified yet');
  assert.equal(fresh.querySelector('.fingerprint').textContent, 'AAAA-5555');
  const go = fresh.querySelector('button');
  assert.equal(go.textContent, 'It matches');
  go.click();
  await flush();
  assert.deepEqual(sent('teams.verify-signer'), [{ type: 'teams.verify-signer', vault: 'v-new', fingerprint: 'AAAA-5555' }]);
  assert.equal($('snack').textContent, 'Demo Team is verified');
});

test('signers: the service\'s keys not matching the list is said plainly', async () => {
  reply = agent(model({ vaults: [vault('v-new', 'Demo Team', SIGNER('not_pinned', 'AAAA-5555'))] }),
    { 'teams.verify-signer': () => ({ ok: false, error: { code: 'keys_mismatch', message: 'the keys do not match the members list' } }) });
  const $ = await openPopup();
  $('teams-signers').querySelector('button').click();
  await flush();
  assert.equal($('snack').textContent, "The keys the service sent don't match this fingerprint. Nothing was changed.");
});

test('confirm: changed keys are a loud warning; left out and refused confirmations say what to do', async () => {
  const person = (extra) => ({ org: 'org-team', org_name: 'Demo Team', account_id: 'acc-bob', email: 'bob@example.com',
    fingerprint: 'BBBB-3333', vaults: 1, pin: 'changed', keys_changed: true, replaced: true, ...extra });
  let answer = ok({ added: 0, skipped: 0, left_out: [{ account: 'acc-bob', fingerprint: 'BBBB-3333', status: 'not_pinned' }] });
  reply = agent(model({ confirm: [person(), person({ account_id: 'acc-carol', email: 'carol@example.com', pin: 'not_pinned', keys_changed: false, replaced: false })] }),
    { 'teams.confirm': () => answer });
  const $ = await openPopup();
  const [bob, carol] = [...$('teams-confirm').querySelectorAll('li')];
  assert.equal(bob.getAttribute('role'), 'alert');
  assert.ok(bob.classList.contains('warn'));
  assert.equal(bob.querySelector('.warn-text').textContent,
    "bob@example.com's keys changed. Compare the new fingerprint with bob@example.com before giving access.");
  assert.equal(carol.querySelector('.warn-text'), null);
  assert.equal(carol.getAttribute('role'), null);

  carol.querySelector('input').value = 'CCCC-1111';
  carol.querySelector('button').click();
  await flush();
  assert.deepEqual(sent('teams.confirm').at(-1), { type: 'teams.confirm', org: 'org-team', account: 'acc-carol', fingerprint: 'CCCC-1111' });
  assert.equal($('snack').textContent, 'Compare the fingerprint with carol@example.com to give access');

  answer = { ok: false, error: { code: 'fingerprint_mismatch', message: 'the fingerprint changed' } };
  bob.querySelector('button').click();
  await flush();
  assert.equal($('snack').textContent, "That fingerprint doesn't match. Compare it again with the person.");
});

test('notices: what happened to a shared vault\'s members list, in one row per vault, dismissed together', async () => {
  const n = (kind, vaultId, name, count) => ({ id: `${kind}:${vaultId}`, kind, vault: vaultId, name, ...(count ? { count } : {}) });
  const teams = model({ vaults: [vault('v-team', 'Demo Team', SIGNER('pinned', 'AAAA-5555'))] });
  teams.browser.notices = [n('shared', 'v-new', 'Demo New'), n('rotated', 'v-team', 'Demo Team'), n('lost_access', 'v-team', 'Demo Team', 1),
    n('unsigned_key', 'v-team', 'Demo Team', 2), n('key_failed', 'v-ops', 'Demo Ops')];
  reply = agent(teams, { 'teams.dismiss': () => { teams.browser.notices = []; return ok(teams); } });
  const $ = await openPopup();
  const rows = [...$('teams-notices').querySelectorAll('li')];
  assert.deepEqual(rows.map((r) => r.querySelector('.title').textContent), ['Changes to Demo Team', 'Changes to Demo Ops']);
  const lines = [...rows[0].querySelectorAll('.sub')].map((x) => x.textContent);
  assert.equal(lines[0], 'The vault got a new key after a manager left');
  assert.match(lines[1], /^1 member lost access\. Ask them to open an up-to-date Passyble once\./);
  assert.match(lines[2], /^2 members may still be able to open this vault, but their new keys aren't confirmed yet\./);
  assert.match(rows[1].querySelector('.sub').textContent, /^A manager who left Demo Ops still has its key, and Passyble couldn't replace it\./);
  rows[0].querySelector('button').click();
  await flush();
  assert.deepEqual(sent('teams.dismiss').map((m) => m.ids), [['rotated:v-team', 'lost_access:v-team', 'unsigned_key:v-team']]);
  assert.equal($('teams-notices'), null);
});

test('notices: a refused members list names who signed it and who was only in it; two managers at once is said calmly', async () => {
  const teams = model({ vaults: [vault('v-team', 'Demo Team', SIGNER('pinned', 'AAAA-5555')), vault('v-ops', 'Demo Ops', SIGNER('pinned', 'AAAA-5555'))] });
  const refused = (id, name, extra) => ({ id: `refused:${id}`, kind: 'refused', vault: id, name, signed_by: 'victor@example.com', same_time: false, kept_ours: true,
    replaced: true, members_only_there: ['bob@example.com', 'eve@example.com'], managers_only_there: ['carol@example.com'], ...extra });
  teams.browser.notices = [refused('v-team', 'Demo Team', { again: true }),
    refused('v-ops', 'Demo Ops', { same_time: true, replaced: false, members_only_there: [], managers_only_there: [] }),
    { id: 'u', kind: 'unusable_key', vault: 'v-ops', name: 'Demo Ops', people: ['bob@example.com'] }];
  reply = agent(teams);
  const $ = await openPopup();
  const lines = [...$('teams-notices').querySelectorAll('li')].map((r) => [...r.querySelectorAll('.sub')].map((x) => x.textContent));
  assert.deepEqual(lines[0], ['victor@example.com tried to change the members of Demo Team. The members stay as they were.',
    'If the change was intended, a manager can add these people again: bob@example.com, eve@example.com',
    'If the change was intended, a manager can make these people managers again: carol@example.com',
    "victor@example.com has tried this again and again. If it wasn't agreed, a manager should remove them from Demo Team. That also ends their right to upload changes.",
    'This browser refused a members list signed by victor@example.com.',
    'This browser made a new list and a new key, so the other devices follow.']);
  const [details] = $('teams-notices').querySelectorAll('details');
  assert.deepEqual([details.open, details.querySelector('summary').textContent, details.querySelectorAll('.sub').length], [false, 'Details', 2]);
  assert.equal($('teams-notices').querySelectorAll('details').length, 1, 'nothing to explain when two managers changed it at once');
  assert.deepEqual(lines[1], ['Two managers changed the members of Demo Ops at the same time, and the change signed by victor@example.com doesn\'t count. Nothing is wrong.',
    'bob@example.com has to sign in to Passyble again, and a manager then confirms the new key']);
});

test('a vault that waits for a newer list, and a key that has to be replaced, are said; nobody can be confirmed meanwhile', async () => {
  const teams = model({ vaults: [{ ...vault('v-team', 'Demo Team', SIGNER('pinned', 'AAAA-5555')), waiting_for: 'newer_list', key_change_due: true }],
    confirm: [{ org: 'org-team', account_id: 'acc-bob', email: 'bob@example.com', vaults: 1, pin: 'not_pinned', keys_changed: false, waiting_for: 'newer_list' }] });
  reply = agent(teams);
  const $ = await openPopup();
  const text = [...$('teams-notices').querySelectorAll('li')].map((r) => r.textContent);
  assert.match(text[0], /^The key of Demo Team has to be replacedSomebody who left still has it/);
  assert.match(text[1], /Changes stay in this browser until it arrives\..*The members can't be changed until then/);
  assert.equal($('teams-confirm').querySelector('input, button'), null);
});

const COPY = { vault: 'v-team', name: 'Demo Team', confirm: 'stamp-1', signed_by: 'ada@example.com', signer_fingerprint: 'AAAA-5555', signer_status: 'pinned',
  accepted_before: false, lists_behind: 0, written_at: 0, can_confirm: 'unknown', compare: true, items_may_be_changed: true, changes: [{ op: 'remove', person: 'dan@example.com' }],
  members: [{ account: 'me', name: 'me@example.com', you: true, role: 'manage' }, { account: 'acc-bob', name: 'bob@example.com', you: false, role: 'edit' },
    { account: 'acc-eve', name: 'eve@example.com', you: false, role: 'view', unusable_key: true, waiting: true }] };

async function openCopy(copy, over = {}) {
  const teams = model({ vaults: [{ ...vault('v-team', 'Demo Team', null), open: false, error: { code: 'rollback' }, old_copy: 'offered' }] });
  reply = agent(teams, { 'teams.old-copy': () => ok(copy), 'teams.old-copy-open': () => ok(teams), ...over });
  const $ = await openPopup();
  const view = $('teams-notices').querySelector('button');
  assert.equal(view.textContent, 'View older copy');
  view.click();
  await flush();
  return $;
}

test('an older copy: what is known, everybody in it, and open read-only; without the role nothing else is offered', async () => {
  const $ = await openCopy({ ...COPY, can_confirm: 'no' });
  assert.equal($('view-oldcopy').hidden, false);
  assert.equal($('oldcopy-heading').textContent, 'Older copy of Demo Team');
  assert.equal(globalThis.document.activeElement, $('oldcopy-body'), 'it starts at the top, with the warnings');
  const text = $('oldcopy-body').textContent;
  for (const x of [/None of your devices has accepted this list/, /Somebody who left and still has the old key could have changed items/, /can't tell how much older/, /AAAA-5555/]) assert.match(text, x);
  assert.equal($('oldcopy-body').querySelectorAll('.oc-members li').length, 3);
  assert.equal($('oc-make'), null);
  $('oc-open').click();
  await flush();
  assert.deepEqual(sent('teams.old-copy-open').map((m) => [m.vault, m.confirm]), [['v-team', 'stamp-1']]);
  assert.equal($('snack').textContent, 'Demo Team is open to read');
  assert.equal($('view-oldcopy').hidden, true);
});

test('a new key from an older copy: nothing is chosen beforehand, every question is asked, and a refusal is no success', async () => {
  let answer = { ok: false, error: { code: 'no_upload', message: 'x' } };
  const $ = await openCopy(COPY, { 'teams.old-copy-confirm': () => answer });
  $('oc-make').click();
  assert.match($('oldcopy-body').textContent, /This browser can't tell whether you still manage this vault/);
  assert.match($('oldcopy-body').textContent, /dan@example\.com removed/);
  const selects = [...$('oldcopy-body').querySelectorAll('select')];
  assert.deepEqual(selects.map((s) => [s.dataset.account, s.value]), [['acc-bob', ''], ['acc-eve', '']]);
  assert.deepEqual([$('oc-compared').checked, $('oc-items').checked], [false, false]);
  const said = () => { $('oc-confirm').click(); return $('oc-error').textContent; };
  const choose = (s, value) => { s.value = value; s.dispatchEvent(new globalThis.Event('change')); };
  choose(selects[0], 'keep');
  assert.equal(said(), 'Decide about each person first');
  choose(selects[1], 'remove');
  assert.equal(said(), 'Compare the fingerprint of ada@example.com first');
  $('oc-compared').checked = true;
  assert.equal(said(), 'Tick first that items in this copy may have been changed');
  assert.deepEqual(sent('teams.old-copy-confirm'), []);
  $('oc-items').checked = true;
  said();
  await flush();
  assert.match($('oc-error').textContent, /Nobody was added or removed\.$/);
  assert.equal($('view-oldcopy').hidden, false);
  answer = ok({ uploaded: false, code: 'network' });
  said();
  await flush();
  assert.match($('snack').textContent, /^Demo Team didn't sync/);
  const { vault: v, confirm, remove, itemsMayBeChanged, compared } = sent('teams.old-copy-confirm').at(-1);
  assert.deepEqual([v, confirm, remove, itemsMayBeChanged, compared], ['v-team', 'stamp-1', ['acc-eve'], true, true]);
});

test('a new key from an older copy needs a fingerprint to compare when the list was never accepted', async () => {
  const $ = await openCopy({ ...COPY, can_confirm: 'yes', signer_fingerprint: '' });
  assert.equal($('oc-make'), null);
  assert.match($('oldcopy-body').textContent, /No fingerprint to compare/);
});
