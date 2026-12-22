// Teams and Family in browser mode: the shared vaults of the user's organisations and direct shares, opened
// with the home vault's keyset and used beside it. Only for a signed-in Passyble account that has any.
//
// A vault key is only ever wrapped to contact keys this user verified (pins in the home vault). The account
// service's "confirmed" or "replaced" flags are never verification: unpinned or changed keys are left out of
// every member change until the user compares fingerprints.
//
// Shared vaults are open only while the home vault is unlocked; nothing decrypted is ever stored.
//
// This browser can't add or remove a vault's own password (that stays in the apps), so a Team rule of
// `second_password` keeps that Team's vaults read-only here until the vault with its keys has one.
import { ErrorCode, PassError } from '../../shared/errors.js';
import { coreMessageIs } from '../../shared/core-message.js';
import { afterCheck, cadenceOf, cloudLive, PLAN_CODES, shouldCheck, TRANSIENT_CODES } from './cloud-cadence.js';
import {
  applyFields, groupsJson, homeRef, mergeFind, mergeSaveCheck, mergeSearch, newLoginItem, sharedRef, urlRulesOf, vaultIdOf, withoutRules,
  withRights,
} from './multi.js';
import { consoleUrl, corePolicy, passwordMode, TeamsHttpError } from './org-api.js';
import { createKnownKeys } from './known-keys.js';
import { createBody, linkBaseOf, sealOptions, sendView, SEND_MAX_BYTES } from './send-client.js';
import { memoryStore } from './teams-store.js';
import { totpCode, totpInfo } from './totp.js';

const REFRESH_MS = 5 * 60_000;
const SEARCH_LIMIT = 20;
const UPLOAD_TRIES = 3;
const PASSWORD_MODES = Object.freeze(['choice', 'second_password', 'one_password']);
export const PIN_SCOPE = 'personal';
const PIN_STATUSES = Object.freeze(['pinned', 'not_pinned', 'changed']);
/** How often a manager's browser asks the account service for one shared vault's members' keys. */
export const PQ_CHECK_MS = 15 * 60_000;
// The English texts of share.waiting_update and share.needs_update: only for a WebAssembly without coreMessageIs.
const WAITING_UPDATE = /quantum-resistant shared vault again/i;
const NEEDS_UPDATE = /uses an older Passyble/i;

export function hasPinApi(agent) {
  return !!agent && ['pinContact', 'contactPinStatus', 'unpinnedChanges'].every((f) => typeof agent[f] === 'function');
}

/** Letters and digits only, upper case, O as 0 and I or L as 1 (as the core's normalize_fingerprint). */
export function normalizeFingerprint(text) {
  return String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

function pinStatusOf(answer) {
  if (!answer || !PIN_STATUSES.includes(answer.status)) return null;
  return answer.status === 'changed'
    ? { status: 'changed', pinned_fingerprint: String(answer.pinned_fingerprint || '') }
    : { status: answer.status };
}

function accountOfChange(change) {
  return String(change?.keys?.account ?? change?.account ?? '');
}

/**
 * The members whose published keys matter for quantum resistance (`SharedInfo`): before the upgrade everyone but
 * this account (all need X-Wing keys), after it the members still waiting for access.
 */
export function pqAccounts(info) {
  if (!info || !Array.isArray(info.members)) return [];
  const resistant = info.quantum_resistant === true;
  return info.members.filter((m) => m && typeof m.account === 'string' && m.account !== info.account && (!resistant || m.waiting === true))
    .map((m) => m.account);
}

/**
 * The popup's short status of a shared vault (`QuantumStatus` or null): `behind` counts only names the manager's
 * browser checked against the account service (`known`), as the desktop app does.
 */
export function pqView(status, known) {
  if (!status || typeof status !== 'object') return null;
  const resistant = status.quantum_resistant === true;
  const behind = Array.isArray(status.behind) ? status.behind.length : 0;
  return { quantum_resistant: resistant, behind: resistant || known ? behind : 0, known: resistant || known === true };
}

export const ACROSS_VAULTS = Object.freeze(new Set([
  'logins.find', 'logins.search', 'logins.fill', 'logins.fill_cross', 'logins.copy', 'totp.get', 'totp.popup',
  'logins.save_check', 'logins.save', 'logins.create', 'logins.get_for_edit', 'logins.update', 'logins.delete',
]));

export function hasTeamsApi(glue) {
  return !!glue && ['multiForUrl', 'multiSearch', 'multiDefaultSaveVault', 'policyCheck', 'publicKeysCheck', 'sendSeal', 'sendLink']
    .every((f) => typeof glue[f] === 'function');
}

export function envelope(text) {
  let out;
  try { out = JSON.parse(text); } catch { throw new PassError(ErrorCode.INTERNAL, 'unreadable answer'); }
  if (out?.error) throw new PassError(typeof out.error.code === 'string' ? out.error.code : ErrorCode.INTERNAL, out.error.message);
  return out?.result;
}

/** The `teams_errors` code of an openShared failure. The WebAssembly gives only the core's English message. */
function openErrorCode(err, g) {
  const text = String(err?.message || err || '');
  // share.waiting_update: a quantum-resistant vault this account waits to get access to again.
  if (coreMessageIs(g, text, 'share.waiting_update', WAITING_UPDATE)) return 'waiting_update';
  if (/not a member|removed|no longer/i.test(text)) return 'not_a_member';
  if (/older|rollback|roll back/i.test(text)) return 'rollback';
  if (/keyset|other keys|keys? (?:do|does)n.t match|mismatch/i.test(text)) return 'keys_mismatch';
  if (/trust|verify|signature|signed/i.test(text)) return 'untrusted';
  return 'internal';
}

function membersNotices(vaultId, name, notice) {
  if (!notice || typeof notice !== 'object') return [];
  const out = [];
  for (const kind of ['reapplied', 'dropped']) {
    const list = notice[kind];
    if (Array.isArray(list) && list.length) out.push({ id: `${kind}:${vaultId}:${Date.now()}`, kind, vault: vaultId, name, count: list.length });
  }
  if (notice.rotated_after_leave) out.push({ id: `rotated:${vaultId}:${Date.now()}`, kind: 'rotated', vault: vaultId, name });
  return out;
}

function ruleOf(r) {
  return { mode: PASSWORD_MODES.includes(r?.mode) ? r.mode : 'choice',
    teams: Array.isArray(r?.teams) ? r.teams.filter((id) => typeof id === 'string') : [] };
}

/**
 * The vaults a Team password rule looks at: `keys` holds the Team's keys, `counted` is what `one_password`
 * checks. `ownPassword()` is true with its own master password, false when linked, null when unknown.
 */
export function teamRuleVaults(local) {
  const home = {
    vault: 'home',
    ownPassword: async () => {
      const access = await local.vaultAccess().catch(() => null);
      return access ? access.kind === 'password' : null;
    },
  };
  return { keys: home, counted: [home] };
}

/** Where the Cloud device and the check times outlive a restarted service worker (storage.session in the extension). */
export function memoryCloudState() {
  let value = null;
  return { get: async () => value, set: async (v) => { value = structuredClone(v); }, remove: async () => { value = null; } };
}

export function createBrowserTeams({ glue, local, account, orgApi, files, sends, store, seen, keyStore = memoryStore('id'), deviceName, homeName,
  settings = async () => ({ auto_lock_secs: null, verify_each_fill: false }), now = () => Date.now(), log = console,
  cloudState = memoryCloudState(), cloudAlarm = async () => {}, online = () => true, random = Math.random }) {
  let orgs = [];
  let sharingKeys = null;
  let device = null;
  let deviceError = '';
  let deviceWaiting = null;
  let held = [];
  let heldEntries = [];
  let invites = 0;
  let shared = [];
  let status = 'off';
  let lastError = '';
  let refreshedAt = 0;
  let refreshing = null;
  let generation = -1;
  const open = new Map();
  const errors = new Map();
  const syncedAt = new Map();
  let notices = [];
  let pending = [];
  let policyNotes = [];
  let myFingerprint = '';
  let passwordRule = null;
  let rulePasswords = null;
  let reported = '';
  let pulling = null;
  // Vaults with a change that isn't on the server yet (their record in `store` is `dirty`).
  const unsent = new Set();
  let filesTurn = Promise.resolve();
  // The keys the account service has for this account (GET /v1/keys), kept while `sharing_keys.uploaded_at` stays.
  let published = null;
  // Quantum-resistant shared vaults (a manager): when each vault's members' keys were fetched, and those keys.
  const pqChecked = new Map();
  const pqDirs = new Map();

  // For every answer of the service with someone's keys, before anything is wrapped for them.
  const known = createKnownKeys({ store: keyStore, log,
    check: async (keys) => safeEnvelope((await glue()).publicKeysCheck(JSON.stringify(keys))) });

  const teamsOn = async () => hasTeamsApi(await glue().catch(() => null));

  function closeAll() {
    for (const o of open.values()) { try { o.sv.free?.(); } catch { /* freed */ } }
    open.clear();
    forgetLists();
  }

  // Lists kept between requests: re-reading every vault's summaries on each popup keystroke is too slow.
  let homeList = null;
  let index = null;

  function forgetLists() {
    homeList = null;
    forgetIndex();
  }

  function homeSummaries(agent) {
    const stamp = typeof agent.homeStamp === 'function' ? agent.homeStamp() : undefined;
    if (stamp && homeList?.stamp === stamp) return homeList.summaries;
    const summaries = envelope(agent.homeSummaries());
    homeList = stamp ? { stamp, summaries } : null;
    return summaries;
  }

  /** A SearchIndex of the lists of `ctx`, kept while the lists are the same objects; null without the API. */
  function indexOf(ctx, g) {
    if (typeof g.SearchIndex !== 'function') return null;
    const lists = ctx.lists;
    if (index && index.lists.length === lists.length && index.lists.every((l, i) => l === lists[i])) return index;
    forgetIndex();
    const flat = ctx.groups.flatMap((group) => (group.summaries || []).map((summary) => ({ vault_id: group.vault_id, summary })));
    index = { lists, index: new g.SearchIndex(groupsJson(ctx.groups)), flat };
    return index;
  }

  function forgetIndex() {
    if (index) { try { index.index.free?.(); } catch { /* freed */ } }
    index = null;
  }

  function lock() {
    closeAll();
    generation = -1;
    Promise.resolve().then(() => cloudAlarm(false)).catch(() => {});
  }

  /** Opens the shared vaults for the current BrowserAgent instance (again after a restart or an unlock). */
  async function ensureOpen() {
    if (!shared.length && !(await store.all().catch(() => [])).length) return false;
    const acc = await account.current().catch(() => null);
    if (!acc?.id) return false;
    const g = await glue();
    if (!hasTeamsApi(g)) return false;
    const recs = await store.all().catch(() => []);
    passwordRule ??= (await seenState()).rule;
    rulePasswords ??= await ruleVaultPasswords();
    return local.withAgent(async (agent, meta) => {
      if (meta.locked) { if (open.size) lock(); return false; }
      if (meta.generation === generation && open.size) return true;
      closeAll();
      generation = meta.generation;
      for (const rec of recs) {
        // Kept only for its unsent changes: the organisation's sign-in rules hold the vault for now.
        if (rec.held === true || heldEntries.some((e) => e.vault_path === rec.path)) continue;
        const entry = shared.find((e) => e.vault_path === rec.path) || rec.entry;
        if (!entry) continue;
        try {
          openOne(agent, rec.file, acc.id, entry, rec.path, rec.etag);
        } catch (err) {
          errors.set(entry.vault_id, openErrorCode(err, g));
        }
      }
      return open.size > 0;
    });
  }

  function openOne(agent, file, accountId, entry, path, etag) {
    const sv = agent.openShared(file, accountId);
    const o = { sv, entry, path, etag, account: accountId, turn: 0, summaries: null, info: null, ref: null };
    readVault(o);
    open.set(o.info?.vault_id || entry.vault_id, o);
    errors.delete(entry.vault_id);
    const notice = safeEnvelope(sv.takeNotice());
    addNotices(membersNotices(o.ref.id, o.ref.name, notice));
    return o;
  }

  function safeEnvelope(text) {
    try { return envelope(text); } catch { return null; }
  }

  function readVault(o) {
    o.info = envelope(o.sv.info());
    o.summaries = envelope(o.sv.summaries());
    o.ref = refOf(o);
    o.signer = signerOf(o);
  }

  /** What the pins say about the manager who signed the current members list, or null. */
  function signerOf(o) {
    if (typeof o.sv.signerStatus !== 'function') return null;
    const status = pinStatusOf(safeEnvelope(o.sv.signerStatus()));
    if (!status) return null;
    return { ...status, account: String(o.info?.signed_by || ''), fingerprint: String(o.info?.signer_fingerprint || '') };
  }

  function refOf(o) {
    const writable = !['view', 'fill'].includes(o.entry?.role) && errors.get(o.entry?.vault_id) !== 'subscription_inactive'
      && !waitsForSecondPassword(o.entry?.org);
    return sharedRef(o.summaries, o.entry, { writable });
  }

  function waitsForSecondPassword(org) {
    return rulePasswords?.keys !== true && !!passwordRule?.teams.includes(org);
  }

  async function ruleVaultPasswords() {
    const scope = teamRuleVaults(local);
    const counted = await Promise.all(scope.counted.map((v) => v.ownPassword()));
    return { keys: await scope.keys.ownPassword(), counted: counted.includes(true) ? true : counted.includes(null) ? null : false };
  }

  async function context() {
    if (!(await ensureOpen())) return null;
    const home = await local.withAgent(async (agent, meta) => (meta.locked ? null : homeSummaries(agent)));
    if (!home) { forgetLists(); return null; }
    const refs = [homeRef(home, homeName())];
    const groups = [withRights(home, refs[0])];
    const lists = [home];
    const byVault = new Map();
    for (const [id, o] of open) {
      refs.push(o.ref);
      groups.push(withRights(o.summaries, o.ref));
      lists.push(o.summaries);
      byVault.set(id, o);
    }
    return { refs, groups, lists, byVault, homeId: refs[0].id };
  }

  /** The secret item of a shared vault, or null. Callers drop it as soon as they used it. */
  function itemOf(o, id) {
    const text = o.sv.item(id);
    try { return JSON.parse(String(text)); } catch { return null; }
  }

  /** Matches the page whatever its website rules: a hidden login is still filled when the user picks it. */
  async function onPage(ctx, vaultId, id, url) {
    const g = await glue();
    const group = ctx.groups.find((x) => x.vault_id === vaultId);
    const hits = envelope(g.multiForUrl(groupsJson([withoutRules(group)]), String(url || '')));
    return (hits || []).some((h) => h.summary?.id === id);
  }

  function recordOf(o, file, dirty) {
    return { path: o.path, vault_id: o.ref.id, account: o.account, file, etag: o.etag, dirty, saved_at: now(), entry: o.entry };
  }

  /** Stores and uploads a changed shared vault (If-Match; a newer remote copy is merged first). */
  async function upload(o) {
    const turn = ++o.turn;
    unsent.add(o.path);
    let file = await local.withAgent(async () => o.sv.save());
    await store.put(recordOf(o, file, true));
    if (!device) return false;
    for (let i = 0; i < UPLOAD_TRIES; i++) {
      let res;
      try {
        res = await files.upload(device, o.path, file, o.etag);
      } catch (err) {
        errors.set(o.ref.id, err?.code || 'network');
        return false;
      }
      if (!res.conflict) {
        o.etag = res.etag || null;
        // A later change of this vault stored its own copy meanwhile: that one stays, still to be sent.
        if (o.turn === turn) {
          unsent.delete(o.path);
          await store.put(recordOf(o, file, false));
        }
        errors.delete(o.ref.id);
        syncedAt.set(o.ref.id, now());
        return true;
      }
      let dl;
      try {
        dl = await files.download(device, o.path, null);
      } catch (err) {
        // The newer copy could not be fetched: the change stays dirty here and goes up at the next check.
        errors.set(o.ref.id, err?.code || 'network');
        return false;
      }
      file = await local.withAgent(async () => {
        const merged = envelope(o.sv.merge(dl.file));
        addNotices(membersNotices(o.ref.id, o.ref.name, merged?.notice));
        readVault(o);
        return o.sv.save();
      });
      o.etag = dl.etag || null;
    }
    errors.set(o.ref.id, 'network');
    return false;
  }

  async function seenState() {
    const s = await seen.get().catch(() => null);
    return { vaults: Array.isArray(s?.vaults) ? s.vaults : [], dismissed: Array.isArray(s?.dismissed) ? s.dismissed : [],
      rule: ruleOf(s?.rule) };
  }

  async function saveSeen(patch) {
    await seen.set({ ...(await seenState()), ...patch }).catch(() => {});
  }

  function addNotices(list) {
    for (const n of list) if (!notices.some((x) => x.kind === n.kind && x.vault === n.vault && x.kind !== 'reapplied')) notices.push(n);
  }

  /**
   * Forgets the account's shared vaults. With `keepUnsent` (the session ended by itself) the copies with changes
   * that never reached the server stay, encrypted, for the next sign-in with the same account.
   */
  async function signedOut({ keepUnsent = false } = {}) {
    closeAll();
    orgs = [];
    shared = [];
    held = [];
    heldEntries = [];
    device = null;
    pending = [];
    notices = [];
    policyNotes = [];
    status = 'off';
    passwordRule = null;
    reported = '';
    published = null;
    pqChecked.clear();
    pqDirs.clear();
    await forgetFiles({ keepUnsent });
    await saveSeen({ rule: null });
    await cloudState.remove().catch(() => {});
    await Promise.resolve(cloudAlarm(false)).catch(() => {});
  }

  async function forgetFiles({ keepUnsent }) {
    if (!keepUnsent) {
      unsent.clear();
      await store.clear().catch(() => {});
      return;
    }
    for (const rec of await store.all().catch(() => [])) if (!rec.dirty) await store.remove(rec.path).catch(() => {});
  }

  /** The public keys the account service has for this account, or null; fetched again when `uploaded_at` changes. */
  async function publishedKeys() {
    if (!sharingKeys) return null;
    const at = sharingKeys.uploaded_at ?? null;
    if (published && at !== null && published.at === at) return published.keys;
    let keys = null;
    try {
      keys = (await orgApi.keys())?.keys || null;
    } catch (err) {
      if ((err?.serviceCode || err?.code) !== 'keys_missing') throw err;
    }
    published = { at, keys };
    return keys;
  }

  /**
   * Makes this account's keyset (with its X-Wing key) and uploads the public keys when the account service has none,
   * other ones, or not the current X-Wing key (the core's `keysNeedPublish`). Run after every refresh.
   */
  async function publishKeys(acc) {
    const made = await local.withAgent(async (agent, meta) => (meta.locked ? null
      : { ...envelope(agent.ensureKeyset(acc.id)), ask: typeof agent.keysNeedPublish === 'function' }));
    if (!made) return;
    myFingerprint = made.fingerprint || '';
    if (!made.ask) {
      // A WebAssembly without the question: the fingerprint only (classic keys).
      if (sharingKeys?.fingerprint === made.fingerprint) return;
    } else {
      let needed;
      try {
        const kept = await publishedKeys();
        needed = await local.withAgent(async (agent, meta) => (meta.locked ? false
          : envelope(agent.keysNeedPublish(acc.id, kept ? JSON.stringify(kept) : undefined))?.needed === true));
      } catch (err) {
        lastError = err?.serviceCode || err?.code || 'internal';
        return;
      }
      if (!needed) return;
    }
    try {
      const keys = await keysToSend(made);
      if (!keys) return;
      const res = await orgApi.putKeys(keys);
      sharingKeys = { fingerprint: res?.fingerprint || made.fingerprint, uploaded_at: null };
      published = null;
    } catch (err) {
      // `reauth_required`: other keys are registered; replacing them needs a fresh sign-in on the website.
      lastError = err?.serviceCode || err?.code || 'internal';
    }
  }

  /**
   * This account's keys as the service can take them, or null when it has those already. One from before 0.2 refuses
   * the quantum-resistant part: it gets the classic keys alone, and is asked again at each refresh, as it may have
   * been updated by then. Its answer decides only what is sent there, never what is wrapped with; without a usable
   * answer this throws and nothing is sent.
   */
  async function keysToSend({ public_keys: keys, fingerprint }) {
    if (!keys?.kem_pub || (await orgApi.features())?.kem_keys === true) return keys;
    if (sharingKeys?.fingerprint === fingerprint) return null;
    const { kem_pub: _kem, sig2: _sig2, ...classic } = keys;
    return classic;
  }

  /** Downloads the shared vaults that changed and uploads unsent changes; the failures, `[{ code, retryAfterMs }]`. */
  function syncFiles(acc, opts) {
    const run = filesTurn.then(() => syncFilesNow(acc, opts));
    filesTurn = run.catch(() => {});
    return run;
  }

  /** A vault whose plan is not live (uploads refused): a quick check skips it, the 5 minute refresh doesn't. */
  function planBlocked(vaultId) {
    return PLAN_CODES.includes(errors.get(vaultId));
  }

  async function syncFilesNow(acc, { fast = false } = {}) {
    const failed = [];
    if (!device) return failed;
    const syncGlue = await glue().catch(() => null);
    const stored = new Map((await store.all().catch(() => [])).map((r) => [r.path, r]));
    const listed = new Set(shared.map((e) => e.vault_path));
    const onHold = new Set(heldEntries.map((e) => e.vault_path));
    for (const [path, rec] of stored) {
      const mine = !rec.account || rec.account === acc.id;
      if (listed.has(path) && mine) continue;
      const o = [...open.values()].find((x) => x.path === path);
      if (o) { try { o.sv.free?.(); } catch { /* freed */ } open.delete(o.ref.id); }
      // On hold: closed, but changes that never reached the server wait for the hold to end.
      if (rec.dirty && mine && onHold.has(path)) {
        if (!rec.held) await store.put({ ...rec, held: true }).catch(() => {});
        continue;
      }
      stored.delete(path);
      unsent.delete(path);
      await store.remove(path).catch(() => {});
    }
    const sent = new Set();
    for (const entry of shared) {
      if (fast && planBlocked(entry.vault_id)) continue;
      const rec = stored.get(entry.vault_path);
      const o = open.get(entry.vault_id) || [...open.values()].find((x) => x.path === entry.vault_path);
      if (o) o.entry = entry;
      let dl;
      try {
        dl = await files.download(device, entry.vault_path, rec?.dirty ? null : rec?.etag || o?.etag || null);
      } catch (err) {
        const code = err?.code || 'network';
        errors.set(entry.vault_id, code);
        failed.push({ code, retryAfterMs: Number(err?.retryAfterMs) || 0 });
        // A busy server is asked again later; a revoked device is replaced at the next refresh.
        if (code === 'busy') return failed;
        if (code === 'signed_out') { await forgetDevice(); return failed; }
        continue;
      }
      if (dl.unchanged) {
        syncedAt.set(entry.vault_id, now());
        if (TRANSIENT_CODES.includes(errors.get(entry.vault_id))) errors.delete(entry.vault_id);
        if (o) readVault(o);
        continue;
      }
      // A copy with changes that aren't on the server yet is merged first, never replaced by the server's.
      const waiting = rec?.dirty === true || unsent.has(entry.vault_path);
      const fromServer = { path: entry.vault_path, vault_id: entry.vault_id, account: acc.id, file: dl.file, etag: dl.etag, dirty: false, saved_at: now(), entry };
      if (!waiting) await store.put(fromServer);
      let replaced = false;
      const opened = await local.withAgent(async (agent, meta) => {
        if (meta.locked) return null;
        if (generation !== meta.generation) { closeAll(); generation = meta.generation; }
        let cur = open.get(entry.vault_id);
        if (!cur && rec?.dirty) {
          try { cur = openOne(agent, rec.file, acc.id, entry, entry.vault_path, rec.etag); } catch { cur = null; }
        }
        if (cur) {
          const merged = envelope(cur.sv.merge(dl.file));
          addNotices(membersNotices(cur.ref.id, cur.ref.name, merged?.notice));
          cur.etag = dl.etag;
          readVault(cur);
          return (merged?.dirty || waiting) && maySend(cur, fast) ? cur : null;
        }
        try {
          openOne(agent, dl.file, acc.id, entry, entry.vault_path, dl.etag);
          replaced = waiting;
        } catch (err) {
          errors.set(entry.vault_id, openErrorCode(err, syncGlue));
        }
        return null;
      });
      // The copy here doesn't open any more, the server's does: nothing in it can be sent.
      if (replaced) { unsent.delete(entry.vault_path); await store.put(fromServer); }
      syncedAt.set(entry.vault_id, now());
      if (opened) { sent.add(opened.path); await upload(opened); }
    }
    const dirty = new Set((await store.all().catch(() => [])).filter((r) => r.dirty).map((r) => r.path));
    for (const o of open.values()) {
      if (dirty.has(o.path) && !sent.has(o.path) && maySend(o, fast)) await upload(o);
    }
    await maintainPq();
    return failed;
  }

  /** May this vault's changes go up? A full refresh also asks again for one whose plan wasn't live. */
  function maySend(o, fast) {
    if (o.ref.can_edit) return true;
    return !fast && planBlocked(o.ref.id) && sharedRef(o.summaries, o.entry, { writable: !['view', 'fill'].includes(o.entry?.role) }).can_edit
      && !waitsForSecondPassword(o.entry?.org);
  }

  /** This account manages the vault and may change it here (no plan or password rule holding it). */
  function manages(o) {
    return o?.info?.role === 'manage' && o.ref?.can_edit === true && typeof o.sv?.pqMaintain === 'function';
  }

  /**
   * The members' published keys, verified by the core against the signed members list; missing ones count as not
   * updated. What the service leaves out for the keys in that list (the quantum-resistant part, or the person) comes
   * from what this browser has seen.
   */
  async function directoryOf(o, accounts) {
    const org = String(o.entry?.org || o.info?.org || '');
    if (!org) return [];
    const out = [];
    for (const account of accounts) {
      const listed = String((o.info?.members || []).find((m) => m.account === account)?.fingerprint || '');
      try {
        const answer = (await orgApi.personKeys(org, account).catch(() => null))?.keys;
        const given = answer && typeof answer === 'object' && answer.account === account ? await known.strongest(answer) : null;
        const seenKeys = await known.seenFor(account, listed).catch((err) => { if (given?.kem_pub) return null; throw err; });
        const keys = seenKeys || given;
        if (keys) out.push(keys);
      } catch { /* what was seen can't be read: not updated for now */ }
    }
    return out;
  }

  /** The keys fetched for `o` that still matter, or null when none were fetched. */
  function directoryKept(o, accounts) {
    const dir = pqDirs.get(o.ref.id);
    return dir ? dir.filter((k) => accounts.includes(k.account)) : null;
  }

  /**
   * After a sync, in every shared vault this account manages that isn't fully quantum-resistant: the members' keys
   * (fetched at most every PQ_CHECK_MS per vault) go to the core, which upgrades the vault to version 4 once
   * every member has an X-Wing key, or gives waiting members access once they have. Uploaded when it changed.
   */
  async function maintainPq() {
    for (const o of [...open.values()]) {
      if (!manages(o)) continue;
      const accounts = pqAccounts(o.info);
      if (o.info.quantum_resistant === true && !accounts.length) continue;
      const id = o.ref.id;
      if (accounts.length && now() - (pqChecked.get(id) ?? -Infinity) >= PQ_CHECK_MS) {
        pqChecked.set(id, now());
        pqDirs.set(id, await directoryOf(o, accounts));
      }
      const dir = directoryKept(o, accounts) || [];
      let changed = false;
      try {
        changed = await local.withAgent(async (agent, meta) => {
          if (meta.locked || open.get(id) !== o) return false;
          const res = envelope(o.sv.pqMaintain(JSON.stringify(dir)));
          if (res?.changed === true) readVault(o);
          return res?.changed === true;
        });
      } catch (err) {
        log.debug?.('[Passyble] quantum-resistance upgrade', err?.code || err);
        continue;
      }
      if (changed) await upload(o);
    }
  }

  /** The short quantum-resistance status of `o` for the popup, or null (no shared vault API, a personal vault). */
  function pqOf(o) {
    if (!o || typeof o.sv?.pqStatus !== 'function') return null;
    const accounts = manages(o) ? pqAccounts(o.info) : [];
    const dir = accounts.length ? directoryKept(o, accounts) : null;
    let status = null;
    try { status = safeEnvelope(o.sv.pqStatus(JSON.stringify(dir || []))); } catch { status = null; }
    return pqView(status, manages(o) && (!accounts.length || dir !== null));
  }

  async function applyPasswordRule(acc) {
    passwordRule = ruleOf({ mode: passwordMode(orgs),
      teams: orgs.filter((o) => o.kind === 'team' && o.policy?.password_mode === 'second_password').map((o) => o.id) });
    rulePasswords = await ruleVaultPasswords();
    for (const o of open.values()) o.ref = refOf(o);
    const has = rulePasswords.counted;
    if (has === null || !orgs.some((o) => o.kind === 'team')) return;
    const answer = `${acc.id}:${has}`;
    if (answer === reported) return;
    try {
      await orgApi.secondPassword(has);
      reported = answer;
    } catch { /* offline, or refused: sent again at the next refresh */ }
  }

  function unmetRule() {
    if (passwordRule?.mode === 'second_password' && rulePasswords?.keys !== true) return 'second_password';
    if (passwordRule?.mode === 'one_password' && rulePasswords?.counted === true) return 'one_password';
    return null;
  }

  async function loadPending() {
    const out = [];
    for (const org of orgs) {
      try {
        const res = await orgApi.confirmations(org.id);
        for (const p of Array.isArray(res?.pending) ? res.pending : []) {
          if (!p || typeof p.account_id !== 'string') continue;
          out.push({ org: org.id, org_name: String(org.name || ''), org_kind: org.kind, account_id: p.account_id, email: String(p.email || ''),
            fingerprint: String(p.fingerprint || ''), keys: p.keys || null, replaced: p.replaced === true,
            previous_fingerprint: p.previous_fingerprint || null, vaults: Array.isArray(p.vaults) ? p.vaults.map(String) : [] });
        }
      } catch { /* not allowed, offline: nothing to confirm from here */ }
    }
    // Seen here first: a part left out later is put back (`confirm`).
    for (const p of out) if (p.keys) p.keys = await known.strongest(p.keys).catch(() => p.keys);
    // Only the pins count: `changed` means other keys than the ones this user verified.
    await local.withAgent(async (agent, meta) => {
      if (meta.locked || !hasPinApi(agent)) return;
      for (const p of out) {
        if (p.keys) p.pin = pinStatusOf(safeEnvelope(agent.contactPinStatus(JSON.stringify(p.keys), PIN_SCOPE)));
      }
    }).catch(() => {});
    pending = out;
  }

  async function checkPolicies() {
    const g = await glue();
    const s = await settings().catch(() => ({}));
    const out = [];
    for (const org of orgs) {
      const policy = corePolicy(org.policy);
      if (!policy) continue;
      const localSec = { auto_lock_secs: s.auto_lock_secs || null, two_step_enabled: org.sign_in_ok !== false };
      if (Number.isFinite(s.master_password_score)) localSec.master_password_score = s.master_password_score;
      try {
        for (const v of envelope(g.policyCheck(JSON.stringify(policy), JSON.stringify(localSec))) || []) {
          out.push({ org: org.id, org_name: String(org.name || ''), rule: String(v.rule || ''), message: String(v.message || '') });
        }
      } catch { /* a policy this build can't read: nothing to say */ }
    }
    policyNotes = out;
  }

  function useDevice(d) {
    device = d || null;
    const entries = Array.isArray(device?.shared) ? device.shared.filter((e) => e && typeof e.vault_path === 'string' && typeof e.vault_id === 'string') : [];
    heldEntries = entries.filter((e) => e.held === true);
    held = heldEntries.map((e) => ({ name: String(e.label || ''), reason: String(e.hold_reason || '') }));
    shared = entries.filter((e) => e.held !== true);
  }

  async function loadCloud() {
    const raw = await cloudState.get().catch(() => null);
    return raw && typeof raw === 'object' ? raw : {};
  }

  async function saveCloud(patch) {
    await cloudState.set({ ...(await loadCloud()), ...patch }).catch(() => {});
  }

  async function lastDevice(acc) {
    const saved = await loadCloud();
    return saved.account === acc.id && saved.device ? saved.device : null;
  }

  async function forgetDevice() {
    device = null;
    await saveCloud({ device: null });
  }

  /** The vaults whose plan is not live, kept with the device for a restarted service worker. */
  function planCodes() {
    return Object.fromEntries(shared.filter((e) => planBlocked(e.vault_id)).map((e) => [e.vault_id, errors.get(e.vault_id)]));
  }

  async function checked(failed) {
    const saved = await loadCloud();
    await saveCloud({ cadence: afterCheck(cadenceOf(saved.cadence), failed, now(), random) });
  }

  async function liveNow() {
    const locked = (await local.info().catch(() => ({ locked: true }))).locked;
    const vaults = shared.map((e) => e.vault_id);
    return cloudLive({ device, locked, vaults, blocked: vaults.filter(planBlocked) });
  }

  /** The quick check alarm runs only while the Cloud plan is live and the vault unlocked. */
  async function armAlarm() {
    const live = await liveNow();
    await Promise.resolve(cloudAlarm(live)).catch(() => {});
    return live;
  }

  /**
   * A quick check of the shared vault files for `reason` (unlock, online, popup, alarm): conditional GETs only,
   * and the full refresh once the account service's 5 minutes are up. Nothing without a Cloud device.
   */
  function pull(reason) {
    pulling ??= pullOnce(reason).finally(() => { pulling = null; });
    return pulling;
  }

  async function pullOnce(reason) {
    const stop = async (skipped) => { await Promise.resolve(cloudAlarm(false)).catch(() => {}); return { skipped }; };
    if (!(await teamsOn())) return stop('off');
    const acc = await account.current().catch(() => null);
    if (!acc?.id) return stop('signed_out');
    if ((await local.info().catch(() => ({ locked: true }))).locked) return stop('locked');
    let saved = await loadCloud();
    if (saved.account && saved.account !== acc.id) { await cloudState.remove().catch(() => {}); saved = {}; }
    const mine = saved.account === acc.id;
    if (!device && mine && saved.device) {
      useDevice(saved.device);
      for (const [id, code] of Object.entries(saved.plan || {})) if (PLAN_CODES.includes(code) && !errors.has(id)) errors.set(id, code);
    }
    if (!device && !(await store.all().catch(() => [])).length) return stop('no_cloud');
    if (!online()) return { skipped: 'offline' };
    if (!shouldCheck(cadenceOf(mine ? saved.cadence : null), reason, now())) return { skipped: 'wait' };
    if (refreshing) { await refreshing; return { checked: true, live: await liveNow() }; }
    // A refresh that failed waits its 5 minutes too; the files are still checked with the device known.
    const accountAt = Math.max(refreshedAt, mine ? Number(saved.at) || 0 : 0, mine ? Number(saved.triedAt) || 0 : 0);
    if (!accountAt || now() - accountAt >= REFRESH_MS) {
      const before = refreshedAt;
      await saveCloud({ account: acc.id, triedAt: now() });
      await refresh({ force: true });
      if (refreshedAt !== before) return { checked: true, live: await liveNow() };
    }
    if (!(await liveNow())) return stop('not_live');
    await ensureOpen().catch(() => false);
    await checked(await syncFiles(acc, { fast: true }));
    return { checked: true, live: await armAlarm() };
  }

  async function doRefresh() {
    if (!(await teamsOn())) { status = 'off'; return; }
    const acc = await account.current().catch(() => null);
    if (!acc?.id) { await signedOut({ keepUnsent: true }); return; }
    lastError = '';
    let me;
    try {
      me = await orgApi.orgs();
    } catch (err) {
      if (err?.code === 'signed_out') { await signedOut({ keepUnsent: true }); return; }
      lastError = err?.code || 'network';
      status = open.size ? 'ready' : 'error';
      return;
    }
    orgs = Array.isArray(me?.organisations) ? me.organisations.filter((o) => o && typeof o.id === 'string') : [];
    sharingKeys = me?.sharing_keys || null;
    await applyPasswordRule(acc);
    try {
      invites = ((await orgApi.invites())?.invites || []).length;
    } catch {
      invites = 0;
    }
    let renewed;
    try {
      renewed = await orgApi.cloudDevice(deviceName());
      deviceError = '';
      deviceWaiting = null;
    } catch (err) {
      renewed = null;
      deviceError = err?.serviceCode || err?.code || 'network';
      deviceWaiting = deviceError === 'device_approval_required' ? (err?.data?.approval || {}) : null;
      // Not reached: the last device stays valid until another one replaces it.
      if (err?.status === 0 || err?.status === 429 || err?.status >= 500) renewed = await lastDevice(acc);
    }
    useDevice(renewed);
    if (!orgs.length && !shared.length && !invites) {
      closeAll();
      // Without the service's list (`deviceError`) nobody said the vaults are gone.
      await forgetFiles({ keepUnsent: !!deviceError });
      status = 'none';
      notices = [];
      pending = [];
      policyNotes = [];
      await saveCloud({ account: acc.id, device, at: now(), plan: {} });
      await armAlarm();
      return;
    }
    status = 'ready';
    const unlocked = !(await local.info()).locked;
    if (unlocked) await publishKeys(acc);
    const s = await seenState();
    // A vault on hold, or one the service gave no list for, is not a removed one.
    const ids = device ? [...shared, ...heldEntries].map((e) => e.vault_id) : s.vaults;
    for (const e of shared) if (!s.vaults.includes(e.vault_id)) addNotices([{ id: `shared:${e.vault_id}`, kind: 'shared', vault: e.vault_id, name: String(e.label || '') }]);
    for (const id of s.vaults) if (!ids.includes(id)) addNotices([{ id: `removed:${id}`, kind: 'removed', vault: id, name: '' }]);
    await saveSeen({ vaults: ids, rule: passwordRule });
    if (unlocked) await ensureOpen().catch(() => false);
    if (device && unlocked) await checked(await syncFiles(acc));
    for (const org of orgs) {
      if (org.keys === 'pending') addNotices([{ id: `awaiting:${org.id}`, kind: 'awaiting', org: org.id, name: String(org.name || '') }]);
    }
    for (const o of open.values()) {
      if (o.info && o.info.anchored === false) {
        addNotices([{ id: `unanchored:${o.ref.id}`, kind: 'unanchored', vault: o.ref.id, name: o.ref.name,
          signed_by: String(o.info.signed_by || ''), fingerprint: String(o.info.signer_fingerprint || '') }]);
      }
    }
    await loadPending();
    await checkPolicies();
    refreshedAt = now();
    await saveCloud({ account: acc.id, device, at: refreshedAt, plan: planCodes() });
    await armAlarm();
  }

  async function refresh({ force = false } = {}) {
    if (!force && refreshedAt && now() - refreshedAt < REFRESH_MS) return model();
    refreshing ??= doRefresh().catch((err) => { lastError = err?.code || 'internal'; log.debug?.('[Passyble] teams refresh', lastError); })
      .finally(() => { refreshing = null; });
    await refreshing;
    return model();
  }

  /** Tries once more to send what isn't on the server yet; how many shared vaults still have such changes. */
  async function sendUnsent({ waitMs = 10_000 } = {}) {
    const left = async () => (await store.all().catch(() => [])).filter((r) => r.dirty).length;
    if (!(await left())) return 0;
    let timer;
    await Promise.race([refresh({ force: true }), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]).catch(() => {});
    clearTimeout(timer);
    return left();
  }

  /** Refresh now and report which shared vaults were reached; `none` when nothing here syncs. */
  async function syncNow() {
    if (refreshing) await refreshing;
    const started = now();
    await refresh({ force: true });
    if (status === 'off' || status === 'none') return { synced: 0, failed: [], none: true };
    if (!shared.length) {
      return status === 'error' ? { synced: 0, failed: [{ vault: '', code: lastError || 'network' }], none: false }
        : { synced: 0, failed: [], none: true };
    }
    let synced = 0;
    const failed = [];
    for (const e of shared) {
      const at = syncedAt.get(e.vault_id);
      const o = open.get(e.vault_id);
      const reached = typeof at === 'number' && at >= started;
      if (reached && (o || !errors.has(e.vault_id))) { synced++; continue; }
      failed.push({ vault: o?.ref?.name || String(e.label || ''), code: errors.get(e.vault_id) || lastError || deviceError || 'network' });
    }
    return { synced, failed, none: false };
  }

  async function model() {
    if (status === 'off' || status === 'none' || (status === 'error' && !orgs.length && !shared.length)) return null;
    const s = await seenState();
    const vaults = [];
    for (const e of shared) {
      const o = open.get(e.vault_id);
      const ref = o?.ref || sharedRef({ vault_id: e.vault_id, role: e.role, can_edit: false, can_reveal: e.role !== 'fill' }, e, { writable: false });
      const code = errors.get(e.vault_id) || '';
      vaults.push({ ...ref, items: o ? (o.summaries?.summaries || []).filter((x) => !x.kind || x.kind === 'login').length : 0,
        open: !!o, error: code ? { code, message: '' } : null, last_sync: syncedAt.get(e.vault_id) ?? null, signer: o?.signer ?? null,
        pq: pqOf(o) });
    }
    const shown = notices.filter((n) => !s.dismissed.includes(n.id));
    const confirmable = pending.filter((p) => !waitsForSecondPassword(p.org));
    return {
      vaults,
      teams: { invites, to_confirm: confirmable.length, notices: shown.length },
      browser: {
        status,
        error: lastError || deviceError || '',
        cloud: !!device,
        device_waiting: deviceWaiting,
        held,
        orgs: await Promise.all(orgs.map(async (o) => ({ id: o.id, kind: o.kind === 'family' ? 'family' : 'team', name: String(o.name || ''),
          role: String(o.role || ''), admin: ['owner', 'admin'].includes(o.role), console_url: consoleUrl(await account.base(), o),
          keys: String(o.keys || '') }))),
        fingerprint: myFingerprint || sharingKeys?.fingerprint || '',
        notices: shown,
        policy: policyNotes,
        password_rule: unmetRule(),
        confirm: confirmable.map(({ keys, pin, ...p }) => ({ ...p, vaults: p.vaults.length, pin: pin?.status || null,
          keys_changed: pin?.status === 'changed' || p.replaced })),
        // The service refuses a send when any organisation forbids it.
        send: orgs.length > 0 && orgs.every((o) => o.policy?.send_allowed !== false),
      },
    };
  }

  async function dismiss(id) {
    const s = await seenState();
    if (typeof id === 'string' && id && !s.dismissed.includes(id)) s.dismissed = [...s.dismissed.slice(-199), id];
    notices = notices.filter((n) => n.id !== id);
    await saveSeen({ dismissed: s.dismissed });
    return model();
  }

  /** Pins `keys` after the user compared `typed` (inside withAgent). Without the pin API it refuses. */
  function pinKeys(agent, meta, keys, typed) {
    if (meta.locked) throw new PassError(ErrorCode.LOCKED, 'The vault is locked');
    if (!hasPinApi(agent)) throw new PassError(ErrorCode.NOT_SUPPORTED, 'this build cannot verify keys');
    try {
      return envelope(agent.pinContact(JSON.stringify(keys), PIN_SCOPE, String(typed || '')));
    } catch (err) {
      if (err?.code === ErrorCode.INTERNAL) throw new PassError('fingerprint_mismatch', 'the fingerprint does not match these keys');
      throw err;
    }
  }

  /** Applies member `changes`, leaving out adds and replace_keys whose keys aren't pinned (`left_out`). */
  function changeMembersPinned(agent, o, changes, g) {
    if (!hasPinApi(agent)) throw new PassError(ErrorCode.NOT_SUPPORTED, 'this build cannot verify keys');
    const problems = (envelope(agent.unpinnedChanges(JSON.stringify(changes))) || [])
      .map((x) => ({ account: String(x?.account || ''), fingerprint: String(x?.fingerprint || ''), ...pinStatusOf(x) }));
    const out = new Set(problems.map((x) => x.account));
    const kept = changes.filter((c) => !out.has(accountOfChange(c)));
    if (kept.length) {
      try {
        envelope(o.sv.changeMembers(JSON.stringify(kept)));
      } catch (err) {
        // share.needs_update: a quantum-resistant vault takes only people with X-Wing keys (Passyble 0.2 or later).
        if (coreMessageIs(g, err?.message, 'share.needs_update', NEEDS_UPDATE)) throw new PassError('needs_update', String(err.message));
        if (err?.code === ErrorCode.INTERNAL) throw new PassError('keys_not_verified', String(err.message || 'keys not verified'));
        throw err;
      }
      readVault(o);
    }
    return { applied: kept.length, left_out: problems };
  }

  /**
   * Pins the person's keys (the only thing that makes them verified), adds them to the members lists this
   * account manages, uploads, then records the confirmation. With anyone left out it is not recorded.
   */
  async function confirm(orgId, accountId, fingerprint) {
    const p = pending.find((x) => x.org === orgId && x.account_id === accountId);
    if (!p) throw new PassError(ErrorCode.NOT_FOUND, 'nobody waits for this confirmation');
    if (waitsForSecondPassword(orgId)) throw readOnly();
    const typed = String(fingerprint || '').trim();
    if (!typed || normalizeFingerprint(typed) !== normalizeFingerprint(p.fingerprint)) {
      throw new PassError('fingerprint_mismatch', 'the fingerprint changed');
    }
    const g = await glue();
    const check = envelope(g.publicKeysCheck(JSON.stringify(p.keys || {})));
    if (!check?.valid || normalizeFingerprint(check.fingerprint) !== normalizeFingerprint(p.fingerprint) || p.keys?.account !== accountId) {
      throw new PassError('keys_mismatch', 'the keys do not match their fingerprint');
    }
    const keys = await known.strongest(p.keys);
    await ensureOpen();
    await local.withAgent(async (agent, meta) => { pinKeys(agent, meta, keys, typed); });
    // Without the list the person would be recorded as confirmed and never get into the vaults.
    const regs = (await orgApi.orgVaults(orgId))?.vaults || [];
    let added = 0;
    let skipped = 0;
    let needsUpdate = false;
    const leftOut = new Map();
    for (const reg of regs) {
      if (!p.vaults.includes(String(reg.id)) && !p.vaults.includes(String(reg.vault_id))) continue;
      const o = open.get(String(reg.vault_id));
      const role = (reg.people || []).find((x) => x.account_id === accountId)?.role;
      if (!o || o.info?.role !== 'manage' || !['manage', 'edit', 'view', 'fill'].includes(role)) { skipped++; continue; }
      const member = (o.info.members || []).find((m) => m.account === accountId);
      let change = null;
      if (!member) change = { op: 'add', keys, role };
      else if (normalizeFingerprint(member.fingerprint) !== normalizeFingerprint(p.fingerprint)) change = { op: 'replace_keys', keys };
      if (change) {
        let res;
        try {
          res = await local.withAgent(async (agent) => changeMembersPinned(agent, o, [change], g));
        } catch (err) {
          // Asked again once they updated: the confirmation stays open.
          if (err?.code === 'needs_update') { needsUpdate = true; continue; }
          throw err;
        }
        for (const x of res.left_out) leftOut.set(x.account, x);
        if (!res.applied) continue;
        if (!(await upload(o))) throw new PassError('network', 'the vault could not be uploaded');
      }
      added++;
    }
    const left_out = [...leftOut.values()];
    if (needsUpdate) return { added, skipped, left_out, needs_update: true };
    if (left_out.length) return { added, skipped, left_out };
    await orgApi.confirm(orgId, accountId, p.fingerprint);
    pending = pending.filter((x) => x !== p);
    return { added, skipped, left_out };
  }

  /**
   * The member side: pins the keys of the manager who signed a shared vault's members list. The keys must be
   * the very ones in the list, and the core checks the typed fingerprint against them.
   */
  async function verifySigner(vaultId, fingerprint) {
    await ensureOpen();
    const o = open.get(String(vaultId || ''));
    if (!o) throw new PassError(ErrorCode.NOT_FOUND, 'no such vault');
    const account = String(o.info?.signed_by || '');
    const expected = String(o.info?.signer_fingerprint || '');
    if (!account || !expected) throw new PassError(ErrorCode.NOT_FOUND, 'the manager who signed it left');
    const typed = String(fingerprint || '').trim();
    if (!typed || normalizeFingerprint(typed) !== normalizeFingerprint(expected)) {
      throw new PassError('fingerprint_mismatch', 'the fingerprint does not match');
    }
    const org = String(o.entry?.org || o.info?.org || '');
    if (!org) throw new PassError(ErrorCode.NOT_SUPPORTED, 'compare it in the Passyble app');
    const keys = (await orgApi.personKeys(org, account))?.keys || null;
    const g = await glue();
    const check = envelope(g.publicKeysCheck(JSON.stringify(keys || {})));
    if (!check?.valid || keys?.account !== account || normalizeFingerprint(check.fingerprint) !== normalizeFingerprint(expected)) {
      throw new PassError('keys_mismatch', 'the keys do not match the members list');
    }
    await known.strongest(keys).catch(() => {});
    await local.withAgent(async (agent, meta) => {
      pinKeys(agent, meta, keys, typed);
      for (const x of open.values()) x.signer = signerOf(x);
    });
    return { vault: o.ref.id, signer: o.signer };
  }

  async function sendCreate({ text, days, maxViews, password }) {
    const g = await glue();
    const data = new TextEncoder().encode(String(text || ''));
    if (!data.length) throw new PassError(ErrorCode.INVALID_PARAMS, 'nothing to send');
    if (data.length > SEND_MAX_BYTES) throw new PassError(ErrorCode.INVALID_PARAMS, 'too large');
    const options = sealOptions({ days, maxViews, password }, now());
    const sealed = g.sendSeal(data, JSON.stringify(options));
    data.fill(0);
    const res = await sends.create(createBody(sealed));
    const id = String(res?.id || '');
    if (!id) throw new PassError(ErrorCode.INTERNAL, 'no send id');
    const link = envelope(g.sendLink(linkBaseOf(res, await sends.linkBase()), id, sealed.key))?.link || '';
    return { id, link, ...sendView({ ...res, id, expires_at: res?.expires_at ?? options.expires_at, max_views: res?.max_views ?? options.max_views }, now()) };
  }

  async function sendList() {
    const res = await sends.list();
    return { sends: (Array.isArray(res?.sends) ? res.sends : []).map((s) => sendView(s, now())).filter((s) => s.id) };
  }

  async function sendRevoke(id) {
    await sends.revoke(id);
    return sendList();
  }

  function readOnly() {
    return new PassError(ErrorCode.READ_ONLY, "You can use this vault's logins but not change them");
  }
  function fillOnly() {
    return new PassError(ErrorCode.FILL_ONLY, 'This login can be filled but not shown or copied');
  }

  async function sharedFill(ctx, o, params, { cross = false, confirmed = false, grant = null }) {
    const id = String(params.id);
    if (cross ? !confirmed : !(await onPage(ctx, o.ref.id, id, params.url))) {
      throw cross ? new PassError(ErrorCode.CANCELLED, 'not confirmed') : new PassError(ErrorCode.URL_MISMATCH, 'not a login of this page');
    }
    if ((await settings().catch(() => ({}))).verify_each_fill && !grant) {
      throw new PassError(ErrorCode.VERIFICATION_REQUIRED, 'confirm with the master password');
    }
    const item = itemOf(o, id);
    if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
    const totp = item.totp ? await totpCode(item.totp, now()) : null;
    const out = { username: item.username || '', password: item.password || '', totp, skips_2fa: false, vault: o.ref };
    item.password = '';
    return out;
  }

  async function editAnswer(o, item) {
    const out = { id: item.id, title: item.title || '', username: item.username || '', password: item.password || '',
      urls: Array.isArray(item.urls) ? item.urls : [], url_rules: urlRulesOf(item), notes: item.notes || '',
      totp: item.totp ? await totpInfo(item.totp, now()) : null, vault: o.ref };
    if (!o.ref.can_edit) out.read_only = true;
    return out;
  }

  function summaryAnswer(o, id) {
    const s = (o.summaries?.summaries || []).find((x) => x.id === id) || {};
    return { id, title: s.title || '', username: s.username || '', has_totp: !!s.has_totp,
      has_passkey: Array.isArray(s.passkeys) && s.passkeys.length > 0, vault: o.ref };
  }

  async function saveTo(o, item) {
    if (!o.ref.can_edit) throw readOnly();
    const res = await local.withAgent(async () => { const r = envelope(o.sv.upsert(JSON.stringify(item))); readVault(o); return r; });
    item.password = '';
    await upload(o);
    return res?.id;
  }

  async function defaultVault(ctx, url) {
    const g = await glue();
    try { return envelope(g.multiDefaultSaveVault(groupsJson(ctx.groups), url || undefined, undefined))?.vault_id ?? ctx.homeId; } catch { return ctx.homeId; }
  }

  /** One request across the open vaults; anything else, or with no shared vault open, goes to `next`. */
  async function handle(method, params = {}, next, { confirmed = false, grant = null } = {}) {
    if (!ACROSS_VAULTS.has(method)) return next(params);
    const ctx = await context().catch(() => null);
    if (!ctx) return next(params);
    const g = await glue();
    const sharedOf = (id) => (typeof id === 'string' ? ctx.byVault.get(vaultIdOf(ctx.groups.slice(1), id)) : null);
    switch (method) {
      case 'logins.find': {
        const home = await next(params);
        if (home?.locked) return home;
        const url = String(params.url || '');
        const kept = indexOf(ctx, g);
        const hits = envelope(kept ? kept.index.forUrl(url) : g.multiForUrl(groupsJson(ctx.groups), url));
        return mergeFind(hits, home, ctx.refs);
      }
      case 'logins.search': {
        const home = await next(params);
        if (home?.locked) return home;
        const limit = Math.min(SEARCH_LIMIT, Number(params.limit) || SEARCH_LIMIT);
        const query = String(params.query || '');
        const kept = indexOf(ctx, g);
        const hits = kept
          ? Array.from(kept.index.searchPositions(query), (i) => kept.flat[i])
          : envelope(g.multiSearch(groupsJson(ctx.groups), query));
        return mergeSearch(hits, home, ctx.refs, limit);
      }
      case 'logins.fill':
      case 'logins.fill_cross': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        return sharedFill(ctx, o, params, { cross: method === 'logins.fill_cross', confirmed, grant });
      }
      case 'totp.get': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        if (!(await onPage(ctx, o.ref.id, String(params.id), params.url))) throw new PassError(ErrorCode.URL_MISMATCH, 'not a login of this page');
        const item = itemOf(o, String(params.id));
        const code = item?.totp ? await totpCode(item.totp, now()) : null;
        if (!code) throw new PassError(ErrorCode.NOT_FOUND, 'no 2FA code');
        return { ...code, vault: o.ref };
      }
      case 'totp.popup': {
        if (!sharedOf(params.id)) return next(params);
        throw new PassError(ErrorCode.NOT_SUPPORTED, 'not here');
      }
      case 'logins.copy': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        const field = params.field;
        if (field === 'password' && !o.ref.can_reveal) throw fillOnly();
        const item = itemOf(o, String(params.id));
        if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
        let text = '';
        if (field === 'username') text = item.username || '';
        else if (field === 'password') text = item.password || '';
        else if (field === 'totp') text = item.totp ? (await totpCode(item.totp, now()))?.code || '' : '';
        item.password = '';
        if (!text) throw new PassError(ErrorCode.NOT_FOUND, 'nothing to copy');
        local.releaseCopy(text);
        return { copied: true, field };
      }
      case 'logins.save_check': {
        const home = await next(params);
        const url = String(params.url || '');
        const username = String(params.username || '');
        const found = [];
        // Hidden logins count too: one filled by hand is not offered as new.
        for (const o of ctx.byVault.values()) {
          const hits = envelope(g.multiForUrl(groupsJson([withoutRules(withRights(o.summaries, o.ref))]), url)) || [];
          for (const h of hits) {
            const s = h.summary;
            if (!s || (s.kind && s.kind !== 'login')) continue;
            if (username && String(s.username || '').trim().toLowerCase() !== username.trim().toLowerCase()) continue;
            const item = itemOf(o, s.id);
            found.push({ ref: o.ref, id: s.id, title: s.title || '', username: s.username || '', same: !!item && item.password === params.password });
            if (item) item.password = '';
          }
        }
        return mergeSaveCheck(home, found, { refs: ctx.refs, username, defaultVault: await defaultVault(ctx, url) });
      }
      case 'logins.save': {
        const o = sharedOf(params.id);
        if (o) {
          const item = itemOf(o, String(params.id));
          if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
          if (params.update === 'username') item.username = String(params.username || '');
          else item.password = String(params.password || '');
          const id = await saveTo(o, item);
          return { id, ...summaryAnswer(o, id) };
        }
        if (params.id) return next(stripVault(params));
        const target = typeof params.vault === 'string' && params.vault ? params.vault : await defaultVault(ctx, params.url);
        if (target === ctx.homeId) return withHome(await next(stripVault(params)), ctx);
        const to = ctx.byVault.get(target);
        if (!to) throw new PassError(ErrorCode.NOT_FOUND, 'no such vault');
        const id = await saveTo(to, newLoginItem({ url: params.url, username: params.username, password: params.password }));
        return { id, ...summaryAnswer(to, id) };
      }
      case 'logins.create': {
        const target = typeof params.vault === 'string' && params.vault ? params.vault : ctx.homeId;
        if (target === ctx.homeId) return withHome(await next(stripVault(params)), ctx);
        const to = ctx.byVault.get(target);
        if (!to) throw new PassError(ErrorCode.NOT_FOUND, 'no such vault');
        const f = params.fields || {};
        const id = await saveTo(to, applyFields(newLoginItem({ url: params.url }), f));
        return { id, ...summaryAnswer(to, id) };
      }
      case 'logins.get_for_edit': {
        const o = sharedOf(params.id);
        if (!o) return withHome(await next(params), ctx);
        if (!o.ref.can_reveal) throw fillOnly();
        const item = itemOf(o, String(params.id));
        if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
        return editAnswer(o, item);
      }
      case 'logins.update': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        if (!o.ref.can_edit) throw readOnly();
        const item = itemOf(o, String(params.id));
        if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
        const id = await saveTo(o, applyFields(item, params.fields || {}));
        return { id, ...summaryAnswer(o, id) };
      }
      case 'logins.delete': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        if (!o.ref.can_edit) throw readOnly();
        await local.withAgent(async () => { envelope(o.sv.delete(String(params.id))); readVault(o); });
        await upload(o);
        return { deleted: true, vault: o.ref };
      }
      default:
        return next(params);
    }
  }

  function stripVault(params) {
    const { vault, ...rest } = params;
    return rest;
  }

  function withHome(res, ctx) {
    return res && typeof res === 'object' ? { ...res, vault: ctx.refs[0] } : res;
  }

  function policies() {
    return orgs.map((o) => corePolicy(o.policy)).filter(Boolean);
  }

  return {
    refresh, syncNow, pull, model, handle, lock, dismiss, confirm, verifySigner, policies, ensureOpen,
    sendCreate, sendList, sendRevoke,
    signedOut, sendUnsent,
    get active() { return open.size > 0; },
  };
}

export { TeamsHttpError };
