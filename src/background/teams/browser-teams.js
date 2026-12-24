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
import { CHANGES_WAIT } from '../../shared/vaults.js';
import { consoleUrl, corePolicy, passwordMode, TeamsHttpError } from './org-api.js';
import { createKnownKeys } from './known-keys.js';
import { createBody, linkBaseOf, sealOptions, sendView, SEND_MAX_BYTES } from './send-client.js';
import { memoryStore } from './teams-store.js';
import { totpCode, totpInfo } from './totp.js';

const REFRESH_MS = 5 * 60_000;
/** A login opened in the editor after a check is saved without another one (pass-agent's EDIT_GRANT). */
const EDIT_GRANT_MS = 10 * 60_000;
/** The 2FA code of a login just filled belongs to that fill's check (pass-agent's PENDING_OTP_TTL). */
const CODE_AFTER_FILL_MS = 3 * 60_000;
const SEARCH_LIMIT = 20;
const UPLOAD_TRIES = 3;
const PASSWORD_MODES = Object.freeze(['choice', 'second_password', 'one_password']);
export const PIN_SCOPE = 'personal';
const PIN_STATUSES = Object.freeze(['pinned', 'not_pinned', 'changed']);
/** How often a manager's browser asks the account service for one shared vault's members' keys. */
export const PQ_CHECK_MS = 15 * 60_000;
/** The kinds of what the core did to a members list by itself (`MembersNotice`), as the notices carry them. */
const MEMBERS_KINDS = Object.freeze(['reapplied', 'dropped', 'rotated', 'lost_access', 'key_failed', 'key_undone']);
/** Those that are only true once the server has the new members list. */
const ONCE_SENT = Object.freeze(['reapplied', 'rotated', 'lost_access']);
/** Notices that are said each time, not once per vault. */
const EACH_TIME = Object.freeze(['reapplied', 'dropped']);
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
 * this account (all need X-Wing keys), after it the members still waiting for access and those whose new key isn't
 * confirmed in the list (`unsigned_key`), who would lose access with the next vault key.
 */
export function pqAccounts(info) {
  if (!info || !Array.isArray(info.members)) return [];
  const resistant = info.quantum_resistant === true;
  return info.members.filter((m) => m && typeof m.account === 'string' && m.account !== info.account
    && (!resistant || m.waiting === true || m.unsigned_key === true)).map((m) => m.account);
}

function sameBytes(a, b) {
  return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);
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

// The core's texts of an openShared failure: said in the browser's language, so they are told apart by their key.
const OPEN_ERRORS = Object.freeze({
  'share.members_rollback': 'rollback', 'share.removed': 'not_a_member', 'share.not_a_member': 'not_a_member',
  'share.keys_mismatch': 'keys_mismatch', 'share.no_keyset': 'no_keyset', 'share.members_invalid': 'untrusted',
  'share.members_unverified': 'untrusted', 'share.genesis_changed': 'untrusted', 'share.handover_not_confirmed': 'untrusted',
});

// The core's refusals of a member change or an upload, each with a text of its own: they never pass for a success or a
// lost connection.
const MEMBER_ERRORS = Object.freeze({
  'share.no_upload': 'no_upload', 'share.members_not_allowed': 'members_not_allowed',
  'server.members_manager_only': 'members_manager_only', 'share.old_copy_changed': 'old_copy_changed',
  'share.old_copy_not_needed': 'old_copy_not_needed', 'share.old_copy_items': 'old_copy_items', 'share.old_copy': 'old_copy',
  'share.not_manager': 'read_only_member',
});

/** `err` with the code of MEMBER_ERRORS when it is one of those. */
function memberError(err, g) {
  const key = Object.keys(MEMBER_ERRORS).find((k) => coreMessageIs(g, err?.message, k));
  return key ? new PassError(MEMBER_ERRORS[key], String(err.message)) : err;
}

/** The `teams_errors` code of an openShared failure. The WebAssembly gives only the core's message. */
function openErrorCode(err, g) {
  const text = String(err?.message || err || '');
  for (const [key, code] of Object.entries(OPEN_ERRORS)) if (coreMessageIs(g, text, key)) return code;
  // share.waiting_update: a quantum-resistant vault this account waits to get access to again.
  if (coreMessageIs(g, text, 'share.waiting_update', WAITING_UPDATE)) return 'waiting_update';
  if (/not a member|removed|no longer/i.test(text)) return 'not_a_member';
  if (/older|rollback|roll back/i.test(text)) return 'rollback';
  if (/keyset|other keys|keys? (?:do|does)n.t match|mismatch/i.test(text)) return 'keys_mismatch';
  if (/trust|verify|signature|signed/i.test(text)) return 'untrusted';
  return 'internal';
}

/** `left`: the account that signed the list and isn't in it any more, or ''. */
function membersNotices(vaultId, name, notice, { keyEpoch = 0, left = '', unusable = [] } = {}) {
  if (!notice || typeof notice !== 'object') return [];
  const out = [];
  for (const kind of ['reapplied', 'dropped']) {
    const list = notice[kind];
    if (Array.isArray(list) && list.length) out.push({ id: `${kind}:${vaultId}:${Date.now()}`, kind, vault: vaultId, name, count: list.length });
  }
  if (notice.rotated_after_leave) out.push({ id: `rotated:${vaultId}:${Date.now()}`, kind: 'rotated', vault: vaultId, name });
  if (Array.isArray(notice.lost_access) && notice.lost_access.length) {
    // Someone whose listed key can't be used has a notice of their own (`unusableNotice`): updating doesn't help them.
    const accounts = notice.lost_access.map(String).filter((a) => !unusable.includes(a));
    if (accounts.length) out.push({ id: `lost_access:${vaultId}:${Date.now()}`, kind: 'lost_access', vault: vaultId, name, accounts, count: accounts.length });
  }
  // One per key: it is tried again at every check, and stays dismissed while it is the same key.
  if (notice.key_change_failed) out.push({ id: `key_failed:${vaultId}:${keyEpoch}`, kind: 'key_failed', vault: vaultId, name, left });
  if (notice.own_key_change_undone) out.push({ id: `key_undone:${vaultId}:${Date.now()}`, kind: 'key_undone', vault: vaultId, name });
  return out;
}

/** The accounts a notice names. */
function namedIn(n) {
  return [n.left, ...(n.kind === 'unusable_key' ? n.accounts : [])].filter(Boolean);
}

/** For a manager: members whose listed key can't be used. They sign in again, then a manager confirms their new keys. */
function unusableNotice(vaultId, name, info) {
  if (info?.role !== 'manage' || !Array.isArray(info.members)) return [];
  const accounts = info.members.filter((m) => m?.unusable_key === true && m.account !== info.account).map((m) => String(m.account)).sort();
  return accounts.length ? [{ id: `unusable_key:${vaultId}:${accounts.join(',')}`, kind: 'unusable_key', vault: vaultId, name, accounts }] : [];
}

/** For a manager: members whose new key isn't confirmed in the signed list yet. Said until that changes or it is dismissed. */
function unsignedNotice(vaultId, name, info) {
  if (info?.role !== 'manage' || !Array.isArray(info.members)) return [];
  const accounts = info.members.filter((m) => m?.unsigned_key === true && m.account !== info.account).map((m) => String(m.account)).sort();
  return accounts.length ? [{ id: `unsigned_key:${vaultId}:${accounts.join(',')}`, kind: 'unsigned_key', vault: vaultId, name, count: accounts.length }] : [];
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

export function createBrowserTeams({ glue, local, account, orgApi, files, sends, store, seen, keyStore = memoryStore('id'), keptStore = memoryStore('id'),
  deviceName, homeName,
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
  // The notices kept in `cloudState` were read (a restarted service worker shows them again).
  let noticesRead = false;
  let cloudTurn = Promise.resolve();
  // Vaults with a change that isn't on the server yet (their record in `store` is `dirty`).
  const unsent = new Set();
  let filesTurn = Promise.resolve();
  // The keys the account service has for this account (GET /v1/keys), kept while `sharing_keys.uploaded_at` stays.
  let published = null;
  // Quantum-resistant shared vaults (a manager): when each vault's members' keys were fetched, and those keys.
  const pqChecked = new Map();
  const pqDirs = new Map();
  // Copies on the server that didn't open here, by path: never stored over the file this browser has. `file` only for
  // one that is older than what this browser had, which the user may look at (`oldCopy`).
  const refused = new Map();
  let oldCopies = false;
  // The paths of the vaults whose members the server doesn't let this account change (`manage` of its `whoami`, or an
  // upload it refused for that), kept in `cloudState` until the next `whoami`.
  const membersOff = new Set();
  /** Of those, the ones the server takes no uploads for either. Only for the role shown. */
  const offReadOnly = new Set();
  let membersOffRead = false;
  // The files in `keptStore`, without their contents: `{ id, path, vault_id, account, name, at }`; null until read.
  let keptFiles = null;
  // E-mail addresses by account id, for the notices, and when each organisation was asked for them.
  const names = new Map();
  const namesAt = new Map();

  // For every answer of the service with someone's keys, before anything is wrapped for them.
  const known = createKnownKeys({ store: keyStore, log,
    check: async (keys) => safeEnvelope((await glue()).publicKeysCheck(JSON.stringify(keys))) });

  const teamsOn = async () => hasTeamsApi(await glue().catch(() => null));

  function closeAll() {
    for (const o of [...open.values()]) closeOne(o);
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
    editsVerified.clear();
    codesDue.clear();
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
    await readMembersOff(acc);
    return local.withAgent(async (agent, meta) => {
      if (meta.locked) { if (open.size) lock(); return false; }
      if (meta.generation === generation && open.size) return true;
      closeAll();
      generation = meta.generation;
      oldCopies = typeof agent.oldCopyPreview === 'function';
      for (const rec of recs) {
        // Kept only for its unsent changes: the organisation's sign-in rules hold the vault for now.
        if (rec.held === true || heldEntries.some((e) => e.vault_path === rec.path)) continue;
        const entry = shared.find((e) => e.vault_path === rec.path) || rec.entry;
        if (!entry) continue;
        try {
          openOne(agent, rec.file, acc.id, entry, rec.path, rec.etag, rec);
        } catch (err) {
          errors.set(entry.vault_id, openErrorCode(err, g));
        }
      }
      return open.size > 0;
    });
  }

  /**
   * Opens a shared vault's file. The core only marks a change that is due to the members list; `maintainPq` or the
   * next change of the vault makes it. `rec`: the stored record `file` comes from, whose unsent copy still has to go up.
   *
   * `saved`: the newest copy that isn't on the server yet: `file` for `store` (`stored`: it is there), `upload` for the
   * server with the core's `mark` for it, or null while the server takes none (`why`: the core's reason, or ''). `notes`:
   * what the core did to the members list, said once the copy that has it is on the server. `refusedEtag`: the server's
   * copy the core didn't take. `lookAgain`: the server's copy is merged once more, whether it changed or not.
   */
  function openOne(agent, file, accountId, entry, path, etag, rec = null) {
    return use(agent.openShared(file, accountId), { file, accountId, entry, path, etag, rec });
  }

  function use(sv, { file, accountId, entry, path, etag, rec = null }) {
    const o = { sv, entry, path, etag, account: accountId, saved: null, notes: [], sending: Promise.resolve(), retryAfterMs: 0,
      refusedEtag: null, lookAgain: rec?.dirty === true && !managesOnServer(entry), freed: false, summaries: null, info: null, ref: null };
    try { allow(o); readVault(o); } catch (err) { o.sv.free?.(); throw err; }
    if (rec?.dirty) {
      o.saved = { file, upload: rec.upload instanceof Uint8Array ? rec.upload : null, mark: '', why: '', stored: true };
      if (Array.isArray(rec.notes)) o.notes = rec.notes;
    }
    const before = open.get(o.info?.vault_id || entry.vault_id);
    if (before) closeOne(before);
    open.set(o.info?.vault_id || entry.vault_id, o);
    // Whether the server takes uploads is not known from a file that opens (`plansLive`).
    if (!planBlocked(entry.vault_id)) errors.delete(entry.vault_id);
    return o;
  }

  function closeOne(o) {
    o.freed = true;
    try { o.sv.free?.(); } catch { /* freed */ }
    for (const [id, x] of open) if (x === o) open.delete(id);
  }

  function safeEnvelope(text) {
    try { return envelope(text); } catch { return null; }
  }

  function readVault(o) {
    o.info = envelope(o.sv.info());
    o.summaries = envelope(o.sv.summaries());
    placeRef(o);
    o.signer = signerOf(o);
  }

  /** What the pins say about the manager who signed the current members list, or null. */
  function signerOf(o) {
    if (typeof o.sv.signerStatus !== 'function') return null;
    const status = pinStatusOf(safeEnvelope(o.sv.signerStatus()));
    if (!status) return null;
    return { ...status, account: String(o.info?.signed_by || ''), fingerprint: String(o.info?.signer_fingerprint || '') };
  }

  /** Whether the server takes this vault from here: not with a role that only reads, a plan that isn't live or a Team rule. */
  function uploadable(entry) {
    return !['view', 'fill'].includes(entry?.role) && !planBlocked(entry?.vault_id) && !waitsForSecondPassword(entry?.org);
  }

  /** Whether the server lets this account change who has access to the vault. */
  function managesOnServer(entry) {
    return !membersOff.has(entry?.vault_path);
  }

  /** The role shown as this account's own: where the server takes no members list from it, a signed manager reads as
   *  what it can still do there. For showing only, nothing is decided by it. */
  function shownRole(entry, role) {
    if (role !== 'manage' || managesOnServer(entry)) return role;
    return offReadOnly.has(entry?.vault_path) ? 'view' : 'edit';
  }

  /** Tells the core what the server takes from here: it makes no members list that couldn't be uploaded. */
  function allow(o) {
    if (o.freed) return;
    o.sv.setMembersAllowed?.(managesOnServer(o.entry));
    o.sv.setUploadAllowed?.(uploadable(o.entry));
  }

  /** Sets what may be done with `o` here, and tells the core. */
  function placeRef(o) {
    allow(o);
    o.ref = sharedRef(o.summaries, o.entry, { writable: uploadable(o.entry) && !isOld(o) });
  }

  function setMembersOff(path, off) {
    if (membersOff.has(path) === off) return;
    if (off) membersOff.add(path);
    else membersOff.delete(path);
    for (const o of open.values()) {
      if (o.path !== path) continue;
      // A list made here that the server doesn't take is given up for the server's: only a merge does that.
      if (off && !isOld(o)) o.lookAgain = true;
      if (o.saved) o.saved.why = '';
      placeRef(o);
    }
  }

  async function keepMembersOff(accountId) {
    await saveCloud({ members_off: { account: accountId, paths: [...membersOff], read_only: [...offReadOnly] } });
  }

  async function readMembersOff(acc) {
    if (membersOffRead) return;
    membersOffRead = true;
    const kept = (await loadCloud()).members_off;
    if (kept?.account !== acc.id || !Array.isArray(kept.paths)) return;
    for (const path of kept.paths) setMembersOff(String(path), true);
    for (const path of Array.isArray(kept.read_only) ? kept.read_only : []) offReadOnly.add(String(path));
  }

  /** Asks the vault server whose members this account may change. Without an answer, the last one stays. */
  async function askMembersOff(acc) {
    let answer;
    try { answer = await files.whoami(device); } catch { return; }
    const listed = Array.isArray(answer?.vaults) ? answer.vaults : [];
    // Only a plain `false` counts: a server from before 0.2 doesn't say.
    const off = new Set(listed.filter((v) => v?.manage === false).map((v) => String(v.path)));
    for (const path of new Set([...membersOff, ...off])) setMembersOff(path, off.has(path));
    offReadOnly.clear();
    for (const v of listed) if (v?.manage === false && v.writable === false) offReadOnly.add(String(v.path));
    await keepMembersOff(acc.id);
  }

  /** An older copy of the vault, open to read only (`openOldCopy`). */
  function isOld(o) {
    return o?.info?.old_copy === true;
  }

  /** The core makes no file for the server for now (`why`); the change waits here, and the server's copy is still merged. */
  function heldBack(o) {
    return !!o?.saved && !o.saved.upload && !!o.saved.why;
  }

  /** Held back until the server has another members list, or lets this account change it again: trying again is no use. */
  function waitsForManager(o) {
    return heldBack(o) && o.saved.why === 'members_manager_only';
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

  /** `own`: this browser made the file or opened it as the current one; the user may go on from it (`confirmOldCopy`). */
  function recordOf(o, saved, dirty) {
    return { path: o.path, vault_id: o.ref.id, account: o.account, file: saved.file, etag: o.etag, dirty, own: true, saved_at: now(), entry: o.entry,
      ...(dirty && saved.upload ? { upload: saved.upload } : {}), ...(dirty && o.notes.length ? { notes: o.notes } : {}) };
  }

  /** Whether `o` is still the open vault: after a lock or a sign-out it is freed, and nothing may be written from it. */
  function isOpen(o) {
    return open.get(o.ref.id) === o;
  }

  function note(o, notice) {
    const members = Array.isArray(o.info?.members) ? o.info.members : [];
    const signer = String(o.info?.signed_by || '');
    o.notes.push(...membersNotices(o.ref.id, o.ref.name, notice, { keyEpoch: Number(o.info?.key_epoch) || 0,
      left: members.some((m) => m.account === signer) ? '' : signer, unusable: members.filter((m) => m.unusable_key === true).map((m) => m.account) }));
  }

  /** The file for the server, or null while the server takes none (making one would make a change that is due). */
  function uploadCopy(o, file, g) {
    if (!uploadable(o.entry)) return { upload: null, mark: '', why: '' };
    if (typeof o.sv.uploadCopy !== 'function') return { upload: file, mark: '', why: '' };
    try {
      const copy = o.sv.uploadCopy();
      const out = { upload: copy.file, mark: copy.mark, why: '' };
      copy.free?.();
      return out;
    } catch (err) {
      log.debug?.('[Passyble] no upload of a shared vault', err?.message || err);
      return { upload: null, mark: '', why: memberError(err, g).code || 'internal' };
    }
  }

  /**
   * Inside withAgent: makes the file that has to go up and stores it as not sent, before the home vault is saved (at
   * the end of withAgent). So wherever the service worker is stopped, no members list is only in the home vault.
   */
  async function keep(o) {
    const g = await glue();
    const file = o.sv.save();
    const saved = { file, ...uploadCopy(o, file, g), stored: false };
    // Making the file makes a change that was due.
    const notice = safeEnvelope(o.sv.takeNotice());
    if (notice) { note(o, notice); readVault(o); }
    o.saved = saved;
    if (saved.why) errors.set(o.ref.id, saved.why);
    unsent.add(o.path);
    await store.put(recordOf(o, saved, true));
    saved.stored = true;
  }

  /** Inside withAgent: stores the vault with nothing to send. True when saving made a members list, which has to go up. */
  async function keepSent(o) {
    const list = o.info?.epoch;
    const file = o.sv.save();
    const notice = safeEnvelope(o.sv.takeNotice());
    if (notice) note(o, notice);
    readVault(o);
    if (o.info?.epoch !== list) { await keep(o); return true; }
    await store.put(recordOf(o, { file }, false));
    return false;
  }

  /** Stores and uploads a changed shared vault (If-Match; a newer remote copy is merged first). */
  async function upload(o) {
    await local.withAgent(async () => {
      if (!isOpen(o)) throw new PassError(ErrorCode.LOCKED, 'The vault was locked');
      await keep(o);
    });
    return send(o);
  }

  /** Uploads `o.saved`, one upload of a vault at a time: each one starts from the etag the one before it left. */
  function send(o) {
    const run = o.sending.then(() => sendNow(o));
    o.sending = run.catch(() => {});
    return run;
  }

  async function sendNow(o) {
    const failed = (err) => {
      errors.set(o.ref.id, err?.code || 'network');
      o.retryAfterMs = Number(err?.retryAfterMs) || 0;
      placeRef(o);
      return false;
    };
    // The server's answer that this account may not change the members: after it, one more upload and no other.
    let refusal = null;
    for (let i = 0; i < UPLOAD_TRIES; i++) {
      // The upload before this one took the change along.
      if (!o.saved) return true;
      if (!device) return false;
      // Not stored (a full disk), or stored while the server took no uploads: first made and stored again.
      if (!o.saved.stored || !o.saved.upload) {
        if (!uploadable(o.entry)) return false;
        const kept = await local.withAgent(async () => { if (isOpen(o)) await keep(o); return isOpen(o); });
        if (!kept || !o.saved?.upload) return false;
      }
      const { saved } = o;
      let res = null;
      try {
        res = await files.upload(device, o.path, saved.upload, o.etag);
      } catch (err) {
        if (err?.code !== 'members_manager_only' || refusal) return failed(err);
        refusal = err;
        setMembersOff(o.path, true);
        await keepMembersOff(o.account);
      }
      if (res && !res.conflict) {
        await arrived(o, saved, res.etag);
        return true;
      }
      if (res && refusal) return failed(null);
      // The server looks at the plan before it compares versions: it is live.
      if (planBlocked(o.ref.id)) { errors.delete(o.ref.id); placeRef(o); }
      let dl;
      try {
        dl = await files.download(device, o.path, null);
      } catch (err) {
        // The newer copy could not be fetched: the change stays dirty here and goes up at the next check.
        return failed(err);
      }
      // An earlier upload whose answer never came.
      if (sameBytes(dl.file, saved.upload)) {
        await arrived(o, saved, dl.etag);
        return true;
      }
      const g = await glue();
      if (!(await local.withAgent(async () => (isOpen(o) ? takeIn(o, dl, true, g) : false)))) return false;
    }
    return failed(refusal);
  }

  /**
   * Inside withAgent: merges the server's copy. What has to go up afterwards is stored at once, each time: the home
   * vault remembers the merged members list when withAgent ends. True when there is something to send.
   */
  async function takeIn(o, dl, waiting, g) {
    o.lookAgain = false;
    let merged;
    try {
      merged = envelope(o.sv.merge(dl.file));
    } catch (err) {
      // Not taken: this browser's own copy stays as it is, and the same one isn't downloaded again.
      o.refusedEtag = dl.etag || null;
      readVault(o);
      errors.set(o.ref.id, openErrorCode(err, g));
      return false;
    }
    o.etag = dl.etag || null;
    o.refusedEtag = null;
    readVault(o);
    // The list made here was given up for the server's: what was to be said about it isn't true any more.
    if (!managesOnServer(o.entry) && o.info?.signed_by !== o.account) o.notes = o.notes.filter((n) => !ONCE_SENT.includes(n.kind));
    note(o, merged?.notice);
    let made = false;
    try { made = maintainNow(o); } catch (err) { log.debug?.('[Passyble] members list', err?.code || err); }
    if (waiting || o.saved || made || (merged?.dirty && o.ref.can_edit)) {
      await keep(o);
      return !heldBack(o);
    }
    return keepSent(o);
  }

  /** `saved` is on the server: only now may the home vault remember its members list. */
  async function arrived(o, saved, etag) {
    o.etag = etag || null;
    errors.delete(o.ref.id);
    syncedAt.set(o.ref.id, now());
    placeRef(o);
    // Closed meanwhile: its record stays unsent, and the next check finds the same file on the server.
    if (!isOpen(o) || o.saved !== saved) return;
    await tell(o, true);
    await local.withAgent(async () => {
      if (!isOpen(o)) return;
      let dirty = false;
      if (typeof o.sv.uploaded === 'function') {
        // After a restart the core doesn't know its mark any more: the copy counts as one from the server.
        const res = safeEnvelope(saved.mark ? o.sv.uploaded(saved.mark) : o.sv.merge(saved.upload));
        dirty = !saved.mark || res?.dirty === true;
        note(o, res?.notice);
        readVault(o);
      }
      // A later change of this vault stored its own copy meanwhile: that one stays, still to be sent.
      if (o.saved !== saved) return;
      o.saved = null;
      unsent.delete(o.path);
      if (dirty) await keepSent(o);
      else await store.put(recordOf(o, saved, false));
    }).catch((err) => log.debug?.('[Passyble] shared vault record', err?.code || err));
    if (isOpen(o) && !o.saved) await tell(o);
  }

  /** Shows what the core did to the members list, once others can get it; what it couldn't do is shown at once. */
  async function tell(o, sent = !o.saved) {
    const wait = (n) => !sent && ONCE_SENT.includes(n.kind);
    const list = o.notes.filter((n) => !wait(n));
    o.notes = o.notes.filter(wait);
    if (!list.length) return;
    await nameThem(o, list);
    addNotices(list);
    await keepNotices(o.account);
  }

  /** The e-mail addresses of an organisation's people, asked at most every REFRESH_MS. */
  async function learnNames(org) {
    if (!org || typeof orgApi.members !== 'function' || now() - (namesAt.get(org) ?? -Infinity) < REFRESH_MS) return;
    namesAt.set(org, now());
    try {
      for (const m of (await orgApi.members(org))?.members || []) if (m?.account_id && m.email) names.set(String(m.account_id), String(m.email));
    } catch { /* not allowed, offline: account ids are shown */ }
  }

  /** Keeps the names of the people `list` is about with it: later they may have left. */
  async function nameThem(o, list) {
    const accounts = list.flatMap(namedIn);
    if (!accounts.length) return;
    if (accounts.some((a) => !names.has(a))) await learnNames(String(o.entry?.org || o.info?.org || ''));
    for (const n of list) {
      const who = Object.fromEntries(namedIn(n).filter((a) => names.has(a)).map((a) => [a, names.get(a)]));
      if (Object.keys(who).length) n.who = who;
    }
  }

  /** A notice as the popup gets it: addresses where they are known, no lists of account ids. */
  function shownNotice({ accounts, who, ...n }) {
    const name = (a) => who?.[a] || names.get(a) || a;
    const out = { ...n };
    if (n.kind === 'key_failed') out.left = n.left && name(n.left) !== n.left ? name(n.left) : '';
    if (n.kind === 'unusable_key') out.people = accounts.map(name);
    return out;
  }

  async function seenState() {
    const s = await seen.get().catch(() => null);
    return { vaults: Array.isArray(s?.vaults) ? s.vaults : [], dismissed: Array.isArray(s?.dismissed) ? s.dismissed : [],
      rule: ruleOf(s?.rule), ...(s?.drafts ? { drafts: s.drafts } : {}) };
  }

  /**
   * Deletes the unsaved changes of the shared vaults this account had and lost. `ids`: every vault of a list the service just
   * answered, those on hold too. While this browser's vault is locked nothing is noted, so the next answer does it.
   */
  async function dropLostDrafts(acc, ids) {
    if ((await local.info()).locked) return;
    const known = (await seenState()).drafts;
    const mine = known?.account === acc.id && Array.isArray(known.vaults) ? known.vaults : [];
    const lost = mine.filter((id) => !ids.includes(id));
    if (lost.length) await local.keptCall('draftsDropVaults', [JSON.stringify(lost)]);
    if (lost.length || ids.length !== mine.length) await saveSeen({ drafts: { account: acc.id, vaults: ids } });
  }

  async function saveSeen(patch) {
    await seen.set({ ...(await seenState()), ...patch }).catch(() => {});
  }

  function addNotices(list) {
    for (const n of list) {
      if (notices.some((x) => x.id === n.id)) continue;
      // The new key came after all.
      if (n.kind === 'rotated') notices = notices.filter((x) => x.kind !== 'key_failed' || x.vault !== n.vault);
      const same = EACH_TIME.includes(n.kind) ? null : notices.find((x) => x.kind === n.kind && x.vault === n.vault);
      if (!same) notices.push(n);
      else if (n.kind === 'lost_access') {
        same.accounts = [...new Set([...same.accounts, ...n.accounts])];
        same.count = same.accounts.length;
      }
    }
  }

  /** The members list notices outlive a restarted service worker: a quick check in the background is where they come from. */
  async function keepNotices(accountId) {
    await saveCloud({ notices: { account: accountId, list: notices.filter((n) => MEMBERS_KINDS.includes(n.kind)) } });
  }

  async function readNotices(acc) {
    if (noticesRead) return;
    noticesRead = true;
    const kept = (await loadCloud()).notices;
    if (kept?.account === acc.id && Array.isArray(kept.list)) addNotices(kept.list.filter((n) => MEMBERS_KINDS.includes(n?.kind)));
  }

  /**
   * Forgets the account's shared vaults. With `keepUnsent` (the session ended by itself) the copies with changes
   * that never reached the server stay, encrypted, for the next sign-in with the same account. The kept files go only
   * with `dropKept`: the user signs out here and was told about them (`sendUnsent`).
   */
  async function signedOut({ keepUnsent = false, dropKept = false } = {}) {
    closeAll();
    editsVerified.clear();
    codesDue.clear();
    orgs = [];
    shared = [];
    held = [];
    heldEntries = [];
    device = null;
    pending = [];
    notices = [];
    noticesRead = false;
    policyNotes = [];
    status = 'off';
    passwordRule = null;
    reported = '';
    published = null;
    pqChecked.clear();
    pqDirs.clear();
    refused.clear();
    names.clear();
    namesAt.clear();
    membersOff.clear();
    offReadOnly.clear();
    membersOffRead = false;
    await forgetFiles({ keepUnsent });
    if (dropKept) {
      await keptStore.clear().catch(() => {});
      keptFiles = null;
    }
    await saveSeen({ rule: null });
    await forgetCloud();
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

  /** The files kept beside the vaults since some of their changes couldn't be added, without their contents. */
  async function keptList() {
    if (keptFiles) return keptFiles;
    const all = await keptStore.all().catch(() => null);
    if (all) keptFiles = all.map(({ file, ...k }) => k);
    return keptFiles || [];
  }

  /** Stores the file of `rec` under another name, until the core finds nothing left to take from it (`retryKept`). */
  async function keepFile(o, rec) {
    // Kept already, by a service worker that was stopped before it stored the new file, say.
    if ((await keptStore.all()).some((k) => k.path === o.path && sameBytes(k.file, rec.file))) return;
    await keptStore.put({ id: crypto.randomUUID(), path: o.path, vault_id: o.ref.id, account: o.account, name: o.ref.name, at: now(), file: rec.file });
    keptFiles = null;
  }

  /**
   * Inside withAgent, before `o`, opened from a download, is stored over the file of `rec`, which isn't open: the changes
   * in it that never reached the server go into `o`, or the file is kept. True when `o` has changes to send now. Throws
   * when the file couldn't be kept: then it may not be replaced.
   */
  async function takeUnsent(o, rec) {
    if (!rec || typeof o.sv.takeUnsentEdits !== 'function') return false;
    const res = envelope(o.sv.takeUnsentEdits(rec.file));
    if (res?.keep) await keepFile(o, rec);
    readVault(o);
    return res?.result === 'taken';
  }

  /** Inside withAgent, once for each vault that opened: tries the kept files again. True when there is something to send. */
  async function retryKept(o) {
    if (o.keptTried) return false;
    o.keptTried = true;
    const mine = (await keptList()).filter((k) => k.path === o.path && k.account === o.account).map((k) => k.id);
    if (!mine.length || typeof o.sv.takeUnsentEdits !== 'function') return false;
    const gone = [];
    let taken = false;
    for (const k of await keptStore.all()) {
      if (!mine.includes(k.id)) continue;
      const res = envelope(o.sv.takeUnsentEdits(k.file));
      if (res?.keep) continue;
      gone.push(k.id);
      taken ||= res?.result === 'taken';
    }
    // Deleted only once the vault with their changes is stored.
    if (taken) { readVault(o); await keep(o); }
    for (const id of gone) await keptStore.remove(id);
    if (gone.length) keptFiles = null;
    return taken;
  }

  /** One notice for each vault with kept files, until it is dismissed or the files are gone. */
  async function keptNotices() {
    const me = (await account.current().catch(() => null))?.id;
    const newest = new Map();
    for (const k of await keptList()) if (k.account === me && !(newest.get(k.vault_id)?.at >= k.at)) newest.set(k.vault_id, k);
    return [...newest.values()].map((k) => ({ id: `edits_kept:${k.id}`, kind: 'edits_kept', vault: k.vault_id, name: k.name }));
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

  /** Which organisations' plans are live, by id, as the account service says: nothing is sent to the vault server for it. */
  async function plansLive() {
    const list = typeof orgApi.me === 'function' ? (await orgApi.me())?.entitlements?.orgs : null;
    return new Map((Array.isArray(list) ? list : []).filter((x) => typeof x?.cloud === 'boolean').map((x) => [String(x.id), x.cloud]));
  }

  /** A vault whose uploads were refused for its plan can be changed again once the plan is live. */
  async function readPlansAgain() {
    const off = shared.filter((e) => errors.get(e.vault_id) === 'subscription_inactive');
    if (!off.length) return;
    const live = await plansLive().catch(() => null);
    for (const e of off) {
      if (live?.get(String(e.org || '')) !== true) continue;
      errors.delete(e.vault_id);
      const o = open.get(e.vault_id);
      if (o) placeRef(o);
    }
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
      if (o) closeOne(o);
      // On hold: closed, but changes that never reached the server wait for the hold to end.
      if (rec.dirty && mine && onHold.has(path)) {
        if (!rec.held) await store.put({ ...rec, held: true }).catch(() => {});
        continue;
      }
      stored.delete(path);
      unsent.delete(path);
      await store.remove(path).catch(() => {});
    }
    if (!fast) await readPlansAgain();
    const sent = new Set();
    for (const entry of shared) {
      if (fast && planBlocked(entry.vault_id)) continue;
      const rec = stored.get(entry.vault_path);
      const o = open.get(entry.vault_id) || [...open.values()].find((x) => x.path === entry.vault_path);
      if (o) o.entry = entry;
      if (o?.saved && !waitsForManager(o) && !o.lookAgain && maySend(o, fast)) {
        // What waits is offered as it is, and a newer copy merged only when the server has one: merging first would
        // change the members list of a vault whose plan isn't live, where it can't be uploaded.
        sent.add(o.path);
        if (await send(o)) continue;
        if (!heldBack(o)) {
          const code = errors.get(entry.vault_id) || 'network';
          failed.push({ code, retryAfterMs: o.retryAfterMs });
          if (code === 'busy') return failed;
          if (code === 'signed_out') { await forgetDevice(); return failed; }
          continue;
        }
      }
      let dl;
      try {
        const had = rec?.dirty && !heldBack(o) ? null : o?.etag || rec?.etag || null;
        dl = await files.download(device, entry.vault_path, o?.lookAgain ? null : o?.refusedEtag || refused.get(entry.vault_path)?.etag || had);
      } catch (err) {
        const code = err?.code || 'network';
        errors.set(entry.vault_id, code);
        failed.push({ code, retryAfterMs: Number(err?.retryAfterMs) || 0 });
        // A busy server is asked again later; a revoked device is replaced at the next refresh.
        if (code === 'busy') return failed;
        if (code === 'signed_out') { await forgetDevice(); return failed; }
        continue;
      }
      // A suspended account's files can't be read either: this one can again.
      if (errors.get(entry.vault_id) === 'account_suspended') errors.delete(entry.vault_id);
      if (dl.unchanged) {
        syncedAt.set(entry.vault_id, now());
        if (TRANSIENT_CODES.includes(errors.get(entry.vault_id))) errors.delete(entry.vault_id);
        if (o) readVault(o);
        continue;
      }
      // An earlier upload whose answer never came: merging it would confirm this browser's own member changes.
      if (o?.saved?.upload && sameBytes(dl.file, o.saved.upload)) {
        await arrived(o, o.saved, dl.etag);
        continue;
      }
      // A copy with changes that aren't on the server yet is merged first, never replaced by the server's.
      const waiting = rec?.dirty === true || unsent.has(entry.vault_path);
      const opened = await local.withAgent(async (agent, meta) => {
        if (meta.locked) return null;
        if (generation !== meta.generation) { closeAll(); generation = meta.generation; }
        oldCopies = typeof agent.oldCopyPreview === 'function';
        let cur = open.get(entry.vault_id);
        if (!cur && rec?.dirty) {
          try { cur = openOne(agent, rec.file, acc.id, entry, entry.vault_path, rec.etag, rec); } catch { cur = null; }
        }
        if (cur && !isOld(cur)) return (await takeIn(cur, dl, waiting, syncGlue)) && maySend(cur, fast) ? cur : null;
        // Also while an older copy is open to read: a file that opens as usual takes its place.
        let next;
        try {
          next = openOne(agent, dl.file, acc.id, entry, entry.vault_path, dl.etag);
        } catch (err) {
          const code = openErrorCode(err, syncGlue);
          if (!cur) errors.set(entry.vault_id, code);
          // Never stored: the file this browser has may be the newer one.
          refused.set(entry.vault_path, { etag: dl.etag || null, file: code === 'rollback' ? dl.file : null });
          return null;
        }
        refused.delete(entry.vault_path);
        // The copy here doesn't open any more, the server's does.
        let taken;
        try {
          taken = await takeUnsent(next, rec);
        } catch (err) {
          log.debug?.('[Passyble] unsent changes of a shared vault', err?.code || err);
          closeOne(next);
          errors.set(entry.vault_id, 'internal');
          return null;
        }
        if (taken) {
          await keep(next);
          return !heldBack(next) && maySend(next, fast) ? next : null;
        }
        unsent.delete(entry.vault_path);
        await store.put({ path: entry.vault_path, vault_id: entry.vault_id, account: acc.id, file: dl.file, etag: dl.etag, dirty: false, own: true,
          saved_at: now(), entry });
        return null;
      });
      syncedAt.set(entry.vault_id, now());
      if (opened) { sent.add(opened.path); await send(opened); }
    }
    for (const o of [...open.values()]) {
      if (o.saved && !sent.has(o.path) && !waitsForManager(o) && maySend(o, fast)) await send(o);
    }
    await maintainPq(fast);
    return failed;
  }

  /** May this vault's changes go up? A full refresh also asks again for one whose plan wasn't live. */
  function maySend(o, fast) {
    if (o.ref.can_edit) return true;
    return !fast && planBlocked(o.ref.id) && sharedRef(o.summaries, o.entry, { writable: !['view', 'fill'].includes(o.entry?.role) }).can_edit
      && !waitsForSecondPassword(o.entry?.org);
  }

  /** This account manages the vault, also as the server has it, and may change it here (no plan or password rule holding it). */
  function manages(o) {
    return !isOld(o) && managesOnServer(o?.entry) && o?.info?.role === 'manage' && o.ref?.can_edit === true && typeof o.sv?.pqMaintain === 'function';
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
   * Inside withAgent: lets the core make what is due in a vault this account manages (a new key after a manager left,
   * member changes to apply again, quantum resistance) with the members' keys at hand. True when the list changed.
   */
  function maintainNow(o) {
    if (!manages(o)) return false;
    const res = envelope(o.sv.pqMaintain(JSON.stringify(directoryKept(o, pqAccounts(o.info)) || [])));
    if (res?.changed !== true) return false;
    readVault(o);
    return true;
  }

  /**
   * After a sync, in every shared vault this account manages, also one that is quantum-resistant with nobody waiting:
   * the core makes the change that opening the vault only marked, upgrades it to version 5 once every member has an
   * X-Wing key, or gives waiting members access once they have. The members' keys it needs are fetched at most every
   * PQ_CHECK_MS per vault. What changed is stored, then uploaded; only then is it said. A vault this browser may not
   * change (`manages`) is left as it is.
   */
  async function maintainPq(fast) {
    for (const o of [...open.values()]) {
      if (isOld(o)) continue;
      const accounts = manages(o) ? pqAccounts(o.info) : [];
      const id = o.ref.id;
      if (accounts.length && now() - (pqChecked.get(id) ?? -Infinity) >= PQ_CHECK_MS) {
        pqChecked.set(id, now());
        pqDirs.set(id, await directoryOf(o, accounts));
      }
      let changed = false;
      try {
        changed = await local.withAgent(async (agent, meta) => {
          if (meta.locked || !isOpen(o)) return false;
          const again = await retryKept(o);
          if (maintainNow(o)) { await keep(o); return true; }
          note(o, safeEnvelope(o.sv.takeNotice()));
          return again;
        });
      } catch (err) {
        // Not stored, or refused by the core: tried again at the next check.
        log.debug?.('[Passyble] members list', err?.code || err);
        continue;
      }
      if (changed && !heldBack(o) && maySend(o, fast)) await send(o);
      else await tell(o);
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
    for (const o of open.values()) placeRef(o);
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

  function saveCloud(patch) {
    cloudTurn = cloudTurn.then(async () => cloudState.set({ ...(await loadCloud()), ...patch })).catch(() => {});
    return cloudTurn;
  }

  function forgetCloud() {
    cloudTurn = cloudTurn.then(() => cloudState.remove()).catch(() => {});
    return cloudTurn;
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

  /** What a restarted service worker knows of the plans: no list is changed in a vault that can't be uploaded. */
  function readPlan(saved) {
    for (const [id, code] of Object.entries(saved.plan || {})) if (PLAN_CODES.includes(code) && !errors.has(id)) errors.set(id, code);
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
    if (saved.account && saved.account !== acc.id) { await forgetCloud(); saved = {}; }
    await readNotices(acc);
    await readMembersOff(acc);
    const mine = saved.account === acc.id;
    if (!device && mine && saved.device) {
      useDevice(saved.device);
      readPlan(saved);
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
    await readNotices(acc);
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
    const before = await loadCloud();
    if (before.account === acc.id) readPlan(before);
    await readMembersOff(acc);
    if (device) await askMembersOff(acc);
    if (!orgs.length && !shared.length && !invites) {
      closeAll();
      // Without the service's list (`deviceError`) nobody said the vaults are gone.
      await forgetFiles({ keepUnsent: !!deviceError });
      if (!deviceError) await dropLostDrafts(acc, []).catch(() => {});
      status = 'none';
      notices = [];
      pending = [];
      policyNotes = [];
      await saveCloud({ account: acc.id, device, at: now(), plan: {}, notices: null });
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
    // Not the answer for a device the service didn't renew, nor while an organisation's sign-in rules hold something back.
    if (device && !deviceError && orgs.every((o) => o.sign_in_ok !== false)) await dropLostDrafts(acc, ids).catch(() => {});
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

  /** Tries once more to send what isn't on the server yet; how many shared vaults still have such changes, or a kept file. */
  async function sendUnsent({ waitMs = 10_000 } = {}) {
    const left = async () => new Set([...(await store.all().catch(() => [])).filter((r) => r.dirty), ...(await keptList())].map((r) => r.path)).size;
    if (!(await left())) return 0;
    let timer;
    await Promise.race([refresh({ force: true }), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]).catch(() => {});
    clearTimeout(timer);
    return left();
  }

  /**
   * Refresh now and report which shared vaults were reached, and whose changes wait here (`waiting`); `none` when
   * nothing here syncs.
   */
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
    const waiting = [];
    for (const e of shared) {
      const at = syncedAt.get(e.vault_id);
      const o = open.get(e.vault_id);
      const reached = typeof at === 'number' && at >= started;
      if (isOld(o)) { failed.push({ vault: o.ref.name, code: 'rollback' }); continue; }
      if (reached && heldBack(o)) { (CHANGES_WAIT.includes(o.saved.why) ? waiting : failed).push({ vault: o.ref.name, code: o.saved.why }); continue; }
      if (reached && (o || !errors.has(e.vault_id))) { synced++; continue; }
      failed.push({ vault: o?.ref?.name || String(e.label || ''), code: errors.get(e.vault_id) || lastError || deviceError || 'network' });
    }
    return { synced, failed, ...(waiting.length ? { waiting } : {}), none: false };
  }

  async function model() {
    if (status === 'off' || status === 'none' || (status === 'error' && !orgs.length && !shared.length)) return null;
    const s = await seenState();
    const vaults = [];
    for (const e of shared) {
      const o = open.get(e.vault_id);
      const ref = o?.ref || sharedRef({ vault_id: e.vault_id, role: e.role, can_edit: false, can_reveal: e.role !== 'fill' }, e, { writable: false });
      const code = errors.get(e.vault_id) || '';
      vaults.push({ ...ref, shown_role: shownRole(e, ref.role), items: o ? (o.summaries?.summaries || []).filter((x) => !x.kind || x.kind === 'login').length : 0,
        key_change_due: o?.info?.key_change_due === true && !isOld(o),
        old_copy: isOld(o) ? 'open' : code === 'rollback' && oldCopies ? 'offered' : '',
        open: !!o, error: code ? { code, message: '' } : null, last_sync: syncedAt.get(e.vault_id) ?? null, signer: o?.signer ?? null,
        pq: pqOf(o) });
    }
    const current = [...open.values()].filter((o) => !isOld(o) && managesOnServer(o.entry)).flatMap((o) => [...unsignedNotice(o.ref.id, o.ref.name, o.info),
      ...unusableNotice(o.ref.id, o.ref.name, o.info)]);
    const shown = [...notices, ...current, ...(await keptNotices())].filter((n) => !s.dismissed.includes(n.id)).map(shownNotice);
    const confirmable = pending.filter((p) => !waitsForSecondPassword(p.org) && !membersOffFor(p));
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

  /** Whether `p` waits for a vault this account manages by its members list, but not on the server any more. */
  function membersOffFor(p) {
    return [...open.values()].some((o) => o.info?.role === 'manage' && !managesOnServer(o.entry)
      && (p.vaults.includes(o.ref.id) || p.vaults.includes(String(o.entry?.id || ''))));
  }

  async function dismiss(ids) {
    const gone = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string' && id);
    const s = await seenState();
    s.dismissed = [...s.dismissed.filter((id) => !gone.includes(id)), ...gone].slice(-200);
    notices = notices.filter((n) => !gone.includes(n.id));
    await saveSeen({ dismissed: s.dismissed });
    const acc = await account.current().catch(() => null);
    if (acc?.id) await keepNotices(acc.id);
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
        const said = memberError(err, g);
        if (said !== err) throw said;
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
    const regs = ((await orgApi.orgVaults(orgId))?.vaults || []).filter((r) => p.vaults.includes(String(r.id)) || p.vaults.includes(String(r.vault_id)));
    // Before any change: a vault whose members can't be changed now leaves the person to confirm later.
    for (const reg of regs) {
      const o = open.get(String(reg.vault_id));
      if (o?.info?.role === 'manage') refuseMemberChange(o);
    }
    let added = 0;
    let skipped = 0;
    let needsUpdate = false;
    const leftOut = new Map();
    for (const reg of regs) {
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
        const sentNow = await upload(o);
        if (heldBack(o)) throw new PassError(o.saved.why, 'the change waits in this browser');
        // The server took no list from this account: the vault went back to the one it has, without this person.
        refuseMemberChange(o);
        if (!sentNow) throw new PassError(errors.get(o.ref.id) || 'network', 'the vault could not be uploaded');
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

  function refuseMemberChange(o) {
    if (isOld(o)) throw new PassError('old_copy', 'an older copy, open to read only');
    if (!managesOnServer(o.entry)) throw new PassError('members_not_allowed', 'not a manager of this vault on the server: nobody was added or removed');
    if (!uploadable(o.entry)) throw new PassError('no_upload', 'the server takes no uploads of this vault: nobody was added or removed');
  }

  /**
   * The files a vault that was refused as older can be opened from, the best first: the one this browser made or had open,
   * then the server's (somebody who left could have changed items in that one; `over`: the record it would replace).
   */
  async function oldCopyFiles(entry) {
    // The newest changes made here are in that file.
    const cur = open.get(entry.vault_id);
    if (cur && !isOld(cur) && cur.saved?.stored === false) await local.withAgent(async () => { if (isOpen(cur)) await keep(cur); });
    const rec = (await store.all().catch(() => [])).find((r) => r.path === entry.vault_path);
    let offer = refused.get(entry.vault_path);
    if (!offer?.file && device) {
      const dl = await files.download(device, entry.vault_path, null).catch(() => null);
      if (dl?.file) offer = { etag: dl.etag || null, file: dl.file };
    }
    // A record from before 0.2 doesn't say whether its file ever opened here: unless it has unsent changes, it doesn't count.
    const own = rec && (rec.own === true || rec.dirty === true);
    return [own ? { file: rec.file, etag: rec.etag, own: true } : null, offer?.file ? { ...offer, own: false, over: rec } : null,
      rec && !own ? { file: rec.file, etag: rec.etag, own: false } : null].filter(Boolean);
  }

  /** The preview of the first of those files the core shows (inside withAgent): `{ from, preview }`. */
  function previewOf(agent, g, list, accountId) {
    let last = new PassError(ErrorCode.NOT_FOUND, 'no copy of this vault');
    for (const from of list) {
      try {
        return { from, preview: envelope(agent.oldCopyPreview(from.file, accountId)) };
      } catch (err) {
        last = memberError(err, g);
        if (last.code === 'old_copy_not_needed') throw last;
      }
    }
    throw last;
  }

  async function oldCopyOf(vaultId, fn) {
    const entry = shared.find((e) => e.vault_id === String(vaultId || ''));
    const acc = await account.current().catch(() => null);
    if (!entry || !acc?.id) throw new PassError(ErrorCode.NOT_FOUND, 'no such vault');
    await ensureOpen();
    const g = await glue();
    const list = await oldCopyFiles(entry);
    try {
      return await local.withAgent(async (agent, meta) => {
        if (meta.locked) throw new PassError(ErrorCode.LOCKED, 'The vault is locked');
        if (typeof agent.oldCopyPreview !== 'function') throw new PassError(ErrorCode.NOT_SUPPORTED, 'this build cannot open an older copy');
        return fn({ agent, g, entry, account: acc.id, ...previewOf(agent, g, list, acc.id) });
      });
    } catch (err) {
      // It opens as usual by now.
      if (err?.code === 'old_copy_not_needed') { refused.delete(entry.vault_path); generation = -1; await refresh({ force: true }); }
      throw err;
    }
  }

  /** What is known about the older copy of a vault: nothing is opened, changed or stored. */
  async function oldCopy(vaultId) {
    const { p, own, entry, me } = await oldCopyOf(vaultId, ({ preview, from, entry: e, account: a }) => ({ p: preview, own: from.own, entry: e, me: a }));
    await learnNames(String(entry.org || ''));
    const name = (a) => names.get(String(a)) || String(a || '');
    const pins = new Map((Array.isArray(p.pins) ? p.pins : []).map((x) => [x.account, x.status]));
    const signer = p.signer_status?.status || 'not_pinned';
    return {
      vault: entry.vault_id, name: String(entry.label || ''), confirm: String(p.confirm || ''),
      signed_by: name(p.signed_by), signer_fingerprint: p.signer_fingerprint || '', signer_status: signer,
      accepted_before: p.accepted_before === true, lists_behind: Number(p.lists_behind) || 0, written_at: Number(p.written_at) || 0,
      can_confirm: ['yes', 'unknown'].includes(p.can_confirm) && managesOnServer(entry) ? p.can_confirm : 'no',
      compare: p.accepted_before !== true || signer !== 'pinned',
      items_may_be_changed: p.key_replaced_since !== false && !own,
      members: (Array.isArray(p.members) ? p.members : []).map((m) => ({ account: String(m.account), name: name(m.account), you: m.account === me,
        role: String(m.role || ''), ...(m.account === me ? { shown_role: shownRole(entry, String(m.role || '')) } : {}),
        pin: pins.get(m.account) || '', waiting: m.waiting === true, unusable_key: m.unusable_key === true })),
      changes: (Array.isArray(p.changes) ? p.changes : []).map((c) => ({ op: String(c?.op || ''), person: name(accountOfChange(c)),
        role: String(c?.role || ''), group: String(c?.group || '') })),
    };
  }

  function openOld({ agent, entry, account: a, from, preview }, confirm) {
    if (!confirm || preview.confirm !== confirm) throw new PassError('old_copy_changed', 'the copy changed since it was shown');
    const o = use(agent.openOldCopy(from.file, a), { file: from.file, accountId: a, entry, path: entry.vault_path, etag: from.etag });
    forgetLists();
    return o;
  }

  /** Opens the copy that was shown (`confirm`) to read, until the vault is locked or a newer file comes. */
  async function openOldCopy(vaultId, confirm) {
    await oldCopyOf(vaultId, (x) => { openOld(x, String(confirm || '')); });
    return model();
  }

  /**
   * A manager makes the copy that was shown the current vault, with a new list and a new key without `remove`. Then as for
   * any change: stored, uploaded, and only then remembered. `{ uploaded, code }`.
   */
  async function confirmOldCopy(vaultId, { confirm, itemsMayBeChanged = false, compared = false, remove = [] } = {}) {
    const shown = await oldCopy(vaultId);
    if (shown.confirm !== confirm) throw new PassError('old_copy_changed', 'the copy changed since it was shown');
    if (shown.can_confirm === 'no') throw new PassError('read_only_member', 'not a manager of this vault');
    if (shown.compare && compared !== true) throw new PassError('fingerprint_mismatch', 'the fingerprint was not compared');
    if (shown.items_may_be_changed && itemsMayBeChanged !== true) throw new PassError('old_copy_items', 'the user has to know about the items');
    const entry = shared.find((e) => e.vault_id === shown.vault);
    if (!managesOnServer(entry)) throw new PassError('members_not_allowed', 'not a manager of this vault on the server: nobody was added or removed');
    if (!uploadable(entry)) throw new PassError('no_upload', 'the server takes no uploads of this vault: nobody was added or removed');
    // The members list may only change when the server takes it: the plan is asked for first.
    if (!device) throw new PassError('network', `no device for the server: ${deviceError}`);
    if ((await plansLive()).get(String(entry.org || '')) === false) throw new PassError('no_upload', 'the plan is not live: nobody was added or removed');
    const stay = shown.members.filter((m) => !m.you && !remove.includes(m.account)).map((m) => m.account);
    const directory = await directoryOf({ entry, info: { members: [] } }, stay);
    const o = await oldCopyOf(vaultId, async (x) => {
      const old = openOld(x, confirm);
      try {
        // Asked above, or the file is this browser's own.
        envelope(old.sv.confirmOldCopy(confirm, true, JSON.stringify(remove), JSON.stringify(directory)));
      } catch (err) {
        closeOne(old);
        errors.set(entry.vault_id, 'rollback');
        throw memberError(err, x.g);
      }
      readVault(old);
      try {
        await takeUnsent(old, x.from.over);
      } catch (err) {
        closeOne(old);
        errors.set(entry.vault_id, 'rollback');
        throw err;
      }
      refused.delete(entry.vault_path);
      await keep(old);
      return old;
    });
    const uploaded = await send(o);
    if (heldBack(o)) return { uploaded: false, code: o.saved.why };
    // Refused on the way: the vault went up with the list from before.
    if (!managesOnServer(entry)) return { uploaded: false, code: 'members_not_allowed' };
    return { uploaded, code: uploaded ? '' : errors.get(o.ref.id) || 'network' };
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
    if (isOld(o)) throw new PassError('old_copy', 'an older copy is only read, never filled');
    const id = String(params.id);
    if (cross ? !confirmed : !(await onPage(ctx, o.ref.id, id, params.url))) {
      throw cross ? new PassError(ErrorCode.CANCELLED, 'not confirmed') : new PassError(ErrorCode.URL_MISMATCH, 'not a login of this page');
    }
    await confirmUse(grant);
    const item = itemOf(o, id);
    if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
    const totp = item.totp ? await totpCode(item.totp, now()) : null;
    if (totp) codesDue.set(id, now());
    const out = { username: item.username || '', password: item.password || '', totp, skips_2fa: false, vault: o.ref };
    item.password = '';
    return out;
  }

  /** "Confirm each fill" counts for every use of a shared login's secrets, as in the home vault. */
  async function confirmUse(grant) {
    if (grant || !(await settings().catch(() => ({}))).verify_each_fill) return;
    throw new PassError(ErrorCode.VERIFICATION_REQUIRED, 'confirm with the master password');
  }

  const codesDue = new Map(); // login id -> when it was filled, its 2FA code still to come

  /** `here`: the code is for a page of the login's site. */
  async function confirmCode(id, here, grant) {
    if (here && now() - (codesDue.get(id) ?? -Infinity) < CODE_AFTER_FILL_MS) return;
    await confirmUse(grant);
  }

  const editsVerified = new Map(); // login id -> when its edit was confirmed with the master password

  /** "Confirm each fill" counts for showing and changing a login too, as in the home vault. */
  async function confirmEdit(id, grant) {
    if (!(await settings().catch(() => ({}))).verify_each_fill) return;
    for (const [key, at] of editsVerified) if (now() - at >= EDIT_GRANT_MS) editsVerified.delete(key);
    if (grant) editsVerified.set(id, now());
    else if (!editsVerified.has(id)) throw new PassError(ErrorCode.VERIFICATION_REQUIRED, 'confirm with the master password');
  }

  /** The 2FA code of a shared login open in the editor, or null when it is none of the shared vaults'. */
  async function code(id, { grant = null } = {}) {
    const ctx = await context().catch(() => null);
    const o = ctx ? ctx.byVault.get(vaultIdOf(ctx.groups.slice(1), id)) : null;
    if (!o) return null;
    if (!o.ref.can_reveal) throw fillOnly();
    await confirmEdit(id, grant);
    const item = itemOf(o, id);
    const res = item?.totp ? await totpCode(item.totp, now()) : null;
    if (!res) throw new PassError(ErrorCode.NOT_FOUND, 'no 2FA code');
    return res;
  }

  /** The trash of every open shared vault this account may change, each item with its `vault`. */
  async function trash() {
    if (!(await ensureOpen())) return [];
    return local.withAgent(async () => [...open.values()].filter((o) => o.ref.can_edit && !isOld(o) && typeof o.sv.trash === 'function')
      .flatMap((o) => envelope(o.sv.trash()).items.map((i) => ({ ...i, vault: o.ref }))));
  }

  async function inTrash(vaultId, id, name, confirmed = async () => {}) {
    await ensureOpen();
    const o = open.get(vaultId);
    if (!o) throw new PassError(ErrorCode.NOT_FOUND, 'no such vault');
    if (!o.ref.can_edit || isOld(o)) throw readOnly();
    await confirmed();
    const res = await local.withAgent(async () => { const r = envelope(o.sv[name](id)); readVault(o); return r; });
    await upload(o);
    return res;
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
        // An older copy is read, never offered on a page: its websites may not be what the members saved.
        return mergeFind((hits || []).filter((h) => !isOld(ctx.byVault.get(h.vault_id))), home, ctx.refs);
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
        await confirmCode(String(params.id), true, grant);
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
        if (field === 'password') await confirmUse(grant);
        else if (field === 'totp') await confirmCode(String(params.id), !!params.url && await onPage(ctx, o.ref.id, String(params.id), params.url), grant);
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
          if (isOld(o)) continue;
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
        if (params.only_new === true) {
          // In whichever vault: a login with this username is never doubled or changed.
          const { url, username, password } = params;
          const known = await handle('logins.save_check', { url, username, password }, next);
          if (known?.action === 'none') return { id: known.id, unchanged: true, ...(known.vault ? { vault: known.vault } : {}) };
          if (known?.action === 'update_password') throw new PassError(ErrorCode.ALREADY_EXISTS, 'a login with this username exists');
        }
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
        await confirmEdit(String(params.id), grant);
        const item = itemOf(o, String(params.id));
        if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
        return editAnswer(o, item);
      }
      case 'logins.update': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        if (!o.ref.can_edit) throw readOnly();
        await confirmEdit(String(params.id), grant);
        const item = itemOf(o, String(params.id));
        if (!item) throw new PassError(ErrorCode.NOT_FOUND, 'no such login');
        const id = await saveTo(o, applyFields(item, params.fields || {}));
        return { id, ...summaryAnswer(o, id) };
      }
      case 'logins.delete': {
        const o = sharedOf(params.id);
        if (!o) return next(params);
        if (!o.ref.can_edit) throw readOnly();
        await confirmEdit(String(params.id), grant);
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
    refresh, syncNow, pull, model, handle, lock, dismiss, confirm, verifySigner, oldCopy, openOldCopy, confirmOldCopy, policies, ensureOpen,
    sendCreate, sendList, sendRevoke,
    signedOut, sendUnsent, code, trash,
    has: (vaultId) => open.has(vaultId),
    /** The open vaults whose items may have unsaved changes; `keptRef` gives one to a call inside `local.withAgent`. */
    keptVaults: () => [...open.values()].filter((o) => !isOld(o) && typeof o.sv.ref === 'function').map((o) => o.ref.id),
    keptRef(vaultId, meta) {
      const o = open.get(vaultId);
      if (!o || isOld(o) || meta.generation !== generation) throw new PassError(ErrorCode.NOT_FOUND, 'this vault is not open');
      return o.sv.ref();
    },
    trashRestore: (vaultId, id) => inTrash(vaultId, id, 'restoreTrashed'),
    trashPurge: (vaultId, id, grant = null) => inTrash(vaultId, id, 'purgeTrashed', () => confirmUse(grant)),
    get active() { return open.size > 0; },
  };
}

export { TeamsHttpError };
