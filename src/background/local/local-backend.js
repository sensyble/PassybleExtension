// Backend for the browser vault. Same surface as NativeClient, backed by the agent's request
// handlers compiled to WebAssembly (BrowserAgent).
//
// After every BrowserAgent call the encrypted file goes to IndexedDB, effects are applied (lock state,
// copy, vault_changed), and the next tick is scheduled with a timer plus a chrome.alarms alarm to wake
// a stopped service worker.
//
// A stopped service worker loses the WebAssembly instance; the next call rebuilds it from IndexedDB and
// the key in storage.session. Pending 2FA codes, grants and rate limits start empty, and a soft lock
// becomes a full lock.
//
// Calls run one at a time because the vault is a single WebAssembly instance and the awaits must not
// interleave. Master passwords are never kept here.
import { coreMessageIs } from '../../shared/core-message.js';
import { ErrorCode, PassError, Reason } from '../../shared/errors.js';
import { isDamaged } from './vault-store.js';

export const TICK_ALARM = 'pass-vault-tick';
// Chrome runs alarms at most every 30 s; the timer covers shorter waits while the worker is up.
const MIN_ALARM_MS = 30_000;
// lastUseAt in storage.session is rewritten only when it moved this much (not on every request).
const SESSION_SLACK_MS = 10_000;
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** A drafts file that couldn't be read is kept this long, in case it can be later. */
export const BAD_DRAFTS_MS = 30 * 24 * 60 * 60_000;
// PassError::Corrupt of the core, always in English in front of its own words.
const CORRUPT = /^vault file is corrupt: /;

export class LocalBackend {
  constructor({ wasm, store, session, config, alarms = null, now = () => Date.now(),
    setTimeout: st = globalThis.setTimeout.bind(globalThis), clearTimeout: ct = globalThis.clearTimeout.bind(globalThis),
    log = console }) {
    this._wasm = wasm;
    this._store = store;
    this._session = session;
    this._config = config;
    this._alarms = alarms;
    this._now = now;
    this._setTimeout = st;
    this._clearTimeout = ct;
    this._log = log;
    this._agent = null;
    this._vaultId = null;
    this._meta = null;
    // The stored vault file that doesn't open: `{ id, kind: 'damaged' | 'newer', at, prevAt, hasPrev }`, else null.
    this._broken = null;
    this._locked = true;
    this._unsaved = null;
    this._stashed = null;
    this._retryTimer = null;
    this._retryMs = 0;
    this._sessionUseAt = 0;
    this._timer = null;
    this._alarmAt = 0;
    this._queue = Promise.resolve();
    this._listeners = new Map();
    this._nextId = 1;
    this._generation = 0;
  }

  get connected() { return true; }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event)?.delete(fn);
  }

  disconnect() {}

  /** A protocol request. `grant` and `confirmed` come only from the background, never from a content script. */
  request(method, params = {}, { grant = null, confirmed = false } = {}) {
    return this._serial(async (agent) => {
      agent.tick(); // an overdue auto-lock happens before the request
      const line = { id: this._allocId(), method, params };
      if (typeof grant === 'string' && grant) line.grant = grant;
      if (confirmed === true) line.confirmed = true;
      const out = parse(agent.handle(JSON.stringify(line)));
      await this._after();
      if (out.error) throw toError(out.error);
      return out.result ?? {};
    });
  }

  /**
   * Runs `fn(agent, { generation, locked })` in turn with every other call, then saves and applies effects.
   * `generation` changes when the instance is rebuilt, so shared vaults must be reopened. `fn` must not call
   * request() (it would wait for itself).
   */
  withAgent(fn) {
    return this._serial(async (agent) => {
      try {
        return await fn(agent, { generation: this._generation, locked: this._locked });
      } finally {
        await this._after();
      }
    });
  }

  /**
   * A quarantined copy (an old-key copy the vault won't fill until the user keeps it), for the review view:
   * `{ id, quarantined, version, kind, title, username, urls }`, never a secret.
   */
  quarantine(id) {
    return this._copyCall('quarantine', [String(id)]);
  }

  /** Keeps the copy as shown (`version` from quarantine()): `{ kept: true, id, title }` or `{ kept: false, changed: true }`. */
  keepQuarantined(id, version) {
    return this._copyCall('acceptQuarantined', [String(id), String(version)]);
  }

  /** Moves the copy to the trash: `{ deleted: true }`. Only a quarantined copy. */
  deleteQuarantined(id, grant = null) {
    return this._copyCall('deleteQuarantined', [String(id), grantArg(grant)]);
  }

  /**
   * A typed item (SSH key, bank account, Wi-Fi network...) whole for the editor, secrets included:
   * `{ id, kind, title, notes, username, password, urls, favorite, attachments, data }`. With "Confirm it's
   * you" on, `verification_required` until a grant comes with it.
   */
  typedItem(id, grant = null) {
    return this._vaultCall('getTypedItem', [String(id), grantArg(grant)]);
  }

  /** Adds or changes a typed item (`{ id?, kind, title?, notes?, username?, password?, urls?, data, passphrase? }`): `{ id, kind, title }`. */
  typedSave(edit, grant = null) {
    return this._vaultCall('saveTypedItem', [JSON.stringify(edit ?? {}), grantArg(grant)]);
  }

  /** Moves a typed item to the trash: `{ deleted: true }`. With "Confirm it's you" on it asks for a grant, as for a login. */
  typedDelete(id, grant = null) {
    return this._vaultCall('deleteTypedItem', [String(id), grantArg(grant)]);
  }

  /**
   * Login `id` whole for the editor, whatever its site (own-items.js): the answer of `logins.get_for_edit`. This and the
   * next three answer `verification_required` without a grant when each use is confirmed.
   */
  loginItem(id, grant = null) { return this._vaultCall('getLogin', [String(id), grantArg(grant)]); }
  loginCode(id, grant = null) { return this._vaultCall('getLoginCode', [String(id), grantArg(grant)]); }
  loginSave(id, fields, grant = null) { return this._vaultCall('saveLogin', [String(id), JSON.stringify(fields ?? {}), grantArg(grant)]); }
  loginDelete(id, grant = null) { return this._vaultCall('deleteLogin', [String(id), grantArg(grant)]); }
  totpPreview(text) { return this._vaultCall('totpPreview', [String(text)]); }

  /** The trash: `{ items: [{ id, kind, title, detail, trashed_at, purge_at }], retention_ms }`, no secrets. */
  trash() { return this._vaultCall('trash', []); }
  trashRestore(id) { return this._vaultCall('restoreTrashed', [String(id)]); }
  trashPurge(id, grant = null) { return this._vaultCall('purgeTrashed', [String(id), grantArg(grant)]); }

  // The automatic breach checks (breach-watch.js). None of them counts as a use of the vault.
  breachWatchEnabled() { return this._vaultCall('breachWatchEnabled', []); }
  setBreachWatchEnabled(on) { return this._vaultCall('setBreachWatchEnabled', [!!on]); }
  breachWatchPlan(nowMs, max) { return this._vaultCall('breachWatchPlan', [Number(nowMs), Math.max(1, Math.floor(Number(max) || 1))]); }
  breachWatchRecord(prefix, body, nowMs) { return this._vaultCall('breachWatchRecord', [String(prefix), String(body ?? ''), Number(nowMs)]); }
  breachWatchRecordError(prefix, nowMs) { return this._vaultCall('breachWatchRecordError', [String(prefix), Number(nowMs)]); }
  breachWatchAlerts() { return this._vaultCall('breachWatchAlerts', []); }
  breachWatchMarkNotified(ids) { return this._vaultCall('breachWatchMarkNotified', [JSON.stringify((ids || []).map(String))]); }
  breachWatchFound() { return this._vaultCall('breachWatchFound', []); }
  breachWatchNextDue(nowMs) { return this._vaultCall('breachWatchNextDue', [Number(nowMs)]); }

  // ---- Unsaved changes and recently generated passwords (kept.js): sealed by the vault, stored beside its file ----

  /** At a sign-out: the drafts file that couldn't be read goes, the readable one stays with its vault. */
  forgetBadDrafts() {
    // Not a reason to build the vault: the app may have it by now.
    return this._serial(async () => {
      if (this._unsaved?.drafts?.bad) {
        const { bad: _bad, ...drafts } = this._unsaved.drafts;
        this._unsaved = { ...this._unsaved, drafts };
      }
      const record = await this._store.load();
      if (record?.draftsBad) await this._store.forgetBadDrafts(record.id);
    }, { load: false });
  }

  /** A call for kept.js. `args` may be a function of withAgent's `{ generation, locked }`: a shared vault's `ref()` serves one call. */
  keptCall(name, args = []) { return this._vaultCall(name, args); }

  /** Hands `fresh`, which just loaded vault `id`, the drafts stored with it: once, and before the vault opens. */
  async _loadDrafts(fresh, id, record, pending = null) {
    if (typeof fresh.loadDrafts !== 'function') return;
    const mine = record?.id === id ? record : null;
    const waiting = pending?.vaultId === id ? pending.drafts : null;
    let bad = waiting?.bad ?? null;
    if (!bad && mine?.draftsBad) {
      if (this._now() - mine.draftsBad.at < BAD_DRAFTS_MS) bad = mine.draftsBad.file;
      else await this._store.forgetBadDrafts(id).catch(() => {});
    }
    const out = parse(fresh.loadDrafts(filled(waiting?.file ?? mine?.drafts), filled(bad)));
    if (out.error) this._log.warn?.('[Passyble] unsaved changes were not read', out.error.code);
  }

  /** What changed in the drafts since the last call: `{ file?, bad? }` (an empty array: delete it), or null. */
  _takeDrafts(agent) {
    if (typeof agent.takeDrafts !== 'function') return null;
    const out = {};
    try {
      const file = agent.takeDrafts();
      if (file) out.file = file;
      const bad = agent.takeDamagedDrafts();
      if (bad) out.bad = bad;
    } catch { /* `not_loaded`: what is stored stays as it is */ }
    return Object.keys(out).length ? out : null;
  }

  _vaultCall(name, args) {
    return this.withAgent(async (agent, meta) => {
      if (typeof agent[name] !== 'function') {
        throw new PassError(ErrorCode.NOT_SUPPORTED, 'This build of the browser vault cannot do this yet');
      }
      agent.tick();
      const out = parse(agent[name](...(typeof args === 'function' ? args(meta) : args)));
      if (out.error) throw toError(out.error);
      return out.result ?? {};
    });
  }

  _copyCall(name, args) {
    return this.withAgent(async (agent) => {
      if (typeof agent[name] !== 'function') {
        throw new PassError(ErrorCode.NOT_SUPPORTED, 'This build of the browser vault cannot review copies');
      }
      agent.tick();
      const out = parse(agent[name](...args));
      if (out.error) throw toError(out.error);
      return out.result ?? {};
    });
  }

  /** A value the Teams code copies: written and cleared like the agent's `copy` effects. */
  releaseCopy(text) {
    if (typeof text === 'string' && text) this._emit('copy', { text });
  }

  /** `source` is 'drive' for a record of the builds that synced Google Drive, else null. */
  info() {
    return this._serial(async (agent) => ({
      hasVault: agent.hasVault(), locked: this._locked, vaultId: this._vaultId,
      createdAt: this._meta?.createdAt ?? 0, backedUpAt: this._meta?.backedUpAt ?? 0,
      source: this._meta?.source ?? null, name: this._meta?.name ?? '', account: this._meta?.account ?? null,
      broken: this._broken ? { kind: this._broken.kind, at: this._broken.at, prev_at: this._broken.prevAt, has_previous: this._broken.hasPrev } : null,
      aside: this._meta?.aside ?? [],
    }));
  }

  /**
   * The user's choice when the stored file doesn't open: the copy from before the last save is used again. The
   * file that doesn't open stays in the record (`aside`). The vault is locked afterwards.
   */
  usePrevious() {
    return this._serial(async (agent) => {
      const broken = this._broken;
      if (!broken?.hasPrev) throw new PassError(ErrorCode.INVALID_STATE, 'There is no earlier copy to use');
      if (!(await this._store.restorePrevious(broken.id, this._now()))) throw new PassError(ErrorCode.INVALID_STATE, 'There is no earlier copy to use');
      this._drop(agent);
      await this._session.clear().catch(() => {});
      this._emit('vault_changed', {});
      return { restored: true };
    });
  }

  /** The stored file that doesn't open, or (`aside`) the newest one kept after another copy took its place. */
  async keptFile({ aside = false } = {}) {
    return this._serial(async () => {
      const rec = await this._store.load();
      return (aside ? rec?.aside?.[0]?.file : this._broken ? rec?.file : null) || null;
    });
  }

  /** Forgets the instance (never its stored file): the next call builds one again. */
  _drop(agent) {
    try { agent.lock(true); } catch { /* no vault */ }
    try { agent.takeEffects(); agent.takeSave(); } catch { /* nothing kept */ }
    agent.free();
    this._agent = null;
    this._vaultId = null;
    this._meta = null;
    this._broken = null;
    this._locked = true;
  }

  /** `kind` of an error that says the vault file itself is the problem, else null. */
  async _damageOf(error) {
    if (error?.code !== 'internal' || !CORRUPT.test(String(error.message || ''))) return null;
    const { glue } = await this._wasm();
    return coreMessageIs(glue, String(error.message).replace(CORRUPT, ''), 'vault.unsupported_version', /newer version of Passyble/i) ? 'newer' : 'damaged';
  }

  /** Notes that the stored file of `record` doesn't open, in the record too (its earlier copy is then never overwritten). */
  async _noteBroken(record, kind) {
    const at = record.updatedAt ?? 0;
    let hasPrev = false;
    if (record.prev?.length) {
      const { BrowserAgent } = await this._wasm();
      const probe = new BrowserAgent(JSON.stringify(await this._config()));
      hasPrev = !parse(probe.load(record.prev)).error;
      probe.free();
    }
    this._broken = { id: record.id, kind, at, prevAt: record.prevAt ?? 0, hasPrev };
    if (!isDamaged(record) || record.damaged.kind !== kind) await this._store.update(record.id, { damaged: { at, kind } }).catch(() => {});
  }

  /** `open(agent)` with a file that turns out to be damaged noted and named; one that opens is no longer damaged. */
  async _openStored(agent, open) {
    const out = parse(open(agent));
    if (!out.error) {
      if (this._broken) {
        this._broken = null;
        await this._store.update(this._vaultId, { damaged: null }).catch(() => {});
      }
      return out.result ?? {};
    }
    const kind = await this._damageOf(out.error);
    if (!kind) throw toError(out.error);
    const record = await this._store.load().catch(() => null);
    if (record?.id === this._vaultId) await this._noteBroken(record, kind);
    throw new PassError(ErrorCode.INTERNAL, out.error.message, kind === 'newer' ? Reason.VAULT_NEWER : Reason.VAULT_DAMAGED);
  }

  /** A new vault takes the place of one that doesn't open: an empty instance to start from. */
  async _replaceBroken(agent) {
    const { BrowserAgent } = await this._wasm();
    const fresh = new BrowserAgent(JSON.stringify(await this._config()));
    this._drop(agent);
    this._agent = fresh;
    return fresh;
  }

  /** The files of a vault that didn't open go along with the one that took its place. */
  async _keepOld(broken) {
    if (!broken) return;
    if (broken.id !== this._vaultId) await this._store.adopt(broken.id, this._vaultId);
    const rec = await this._store.load().catch(() => null);
    if (rec?.id === this._vaultId) this._meta = { ...(this._meta || {}), aside: asideOf(rec) };
  }

  /** The master password rule for a new password. Needs no vault, so it doesn't wait for the queue. */
  async checkMasterPassword(password, names = []) {
    const { checkMasterPassword } = await this._wasm();
    if (typeof checkMasterPassword !== 'function') {
      throw new PassError(ErrorCode.NOT_SUPPORTED, 'This build of the browser vault has no master password check');
    }
    const list = Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n) : [];
    const out = parse(checkMasterPassword(String(password ?? ''), JSON.stringify(list)));
    if (out.error) throw toError(out.error);
    return {
      ok: out.ok === true,
      score: Number.isInteger(out.score) ? out.score : 0,
      label: typeof out.label === 'string' ? out.label : '',
      entropy_bits: Number.isFinite(out.entropy_bits) ? out.entropy_bits : 0,
      issues: Array.isArray(out.issues) ? out.issues.filter((i) => typeof i === 'string') : [],
      name: typeof out.name === 'string' ? out.name : '',
      min_length: Number.isInteger(out.min_length) ? out.min_length : 0,
    };
  }

  create(password, fields = {}) {
    return this._serial(async (agent) => {
      const broken = this._broken;
      if (agent.hasVault() && !broken) throw new PassError(ErrorCode.INVALID_STATE, 'There is a vault in this browser already');
      const res = this._result((broken ? await this._replaceBroken(agent) : agent).create(String(password)));
      this._vaultId = res.vault_id;
      this._meta = { createdAt: this._now(), backedUpAt: 0, ...fields };
      await this._after({ fields });
      // Not while the new vault's own save is still waiting: then the old files stay where they are.
      if (!this._unsaved) await this._keepOld(broken);
      return res;
    });
  }

  /** A vault file the user picked, checked with its master password before anything is stored. */
  openFile(file, password, fields = {}) {
    return this._openFile(file, (fresh) => fresh.unlock(String(password)), fields);
  }

  openFileWithAccountKey(file, accountKey, fields = {}) {
    return this._openFile(file, (fresh) => fresh.unlockWithAccountKey(accountKey), fields);
  }

  /** What a vault file opens with, without opening it. WebAssembly from an older core can't tell: "password". */
  async fileAccess(file) {
    const { glue } = await this._wasm();
    if (typeof glue?.vaultFileAccess !== 'function') return { kind: 'password', account: null, ak_id: null, account_recovery: false };
    return this._result(glue.vaultFileAccess(file));
  }

  vaultAccess() {
    return this._serial(async (agent) => {
      if (!agent.hasVault()) return null;
      if (typeof agent.vaultAccess !== 'function') return { kind: 'password', account: null, ak_id: null, account_recovery: false };
      return this._result(agent.vaultAccess());
    });
  }

  /** Opens a linked vault with a pass-wasm `AccountKey` (the caller frees it). */
  unlockWithAccountKey(accountKey) {
    return this._serial(async (agent) => {
      const res = await this._openStored(agent, (a) => a.unlockWithAccountKey(accountKey));
      await this._after();
      return res;
    });
  }

  verifyAccountKey(accountKey) {
    return this._serial(async (agent) => {
      const res = this._result(agent.verifyAccountKey(accountKey));
      await this._after();
      return res;
    });
  }

  _openFile(file, open, fields) {
    return this._serial(async (agent) => {
      const broken = this._broken;
      if (agent.hasVault() && !broken) throw new PassError(ErrorCode.INVALID_STATE, 'There is a vault in this browser already');
      const { BrowserAgent } = await this._wasm();
      const fresh = new BrowserAgent(JSON.stringify(await this._config()));
      const record = await this._store.load().catch(() => null);
      let res;
      try {
        res = this._result(fresh.load(file));
        await this._loadDrafts(fresh, res.vault_id, record);
        this._result(open(fresh));
      } catch (err) {
        fresh.free();
        throw err;
      }
      this._drop(agent);
      this._agent = fresh;
      this._vaultId = res.vault_id;
      await this._store.save(res.vault_id, file, this._now(), fields);
      this._meta = { createdAt: this._now(), backedUpAt: 0, ...fields };
      await this._keepOld(broken);
      await this._after();
      return { vault_id: res.vault_id };
    });
  }

  unlock(password) {
    return this._serial(async (agent) => {
      const res = await this._openStored(agent, (a) => a.unlock(String(password)));
      await this._after();
      return res;
    });
  }

  verifyPassword(password) {
    return this._serial(async (agent) => {
      const res = this._result(agent.verifyPassword(String(password)));
      await this._after();
      return res;
    });
  }

  lock(completely = false) {
    return this._serial(async (agent) => {
      const res = this._result(agent.lock(!!completely));
      await this._after();
      return res;
    });
  }

  setOptions(options) {
    return this._serial(async (agent) => {
      this._result(agent.setOptions(JSON.stringify(options)));
      await this._after();
      return {};
    });
  }

  tick() {
    return this._serial(async (agent) => {
      agent.tick();
      await this._after();
    });
  }

  /** The encrypted vault file now, or null without a vault. `backup`: clears "Not backed up". */
  exportVault({ backup = true } = {}) {
    return this._serial(async (agent) => {
      const file = agent.exportVault();
      await this._after();
      if (!file) return null;
      if (backup && this._vaultId) {
        const at = this._now();
        await this._store.update(this._vaultId, { backedUpAt: at });
        this._meta = { ...(this._meta || {}), backedUpAt: at };
      }
      return file;
    });
  }

  /**
   * The vault file and its key for moving this browser's vault into the Passyble app, checked by opening a
   * second instance with `open(fresh)`. This browser's own instance is left as it is. `open` null: that instance is
   * unlocked and its own key is given (`locked` when it isn't). The caller clears `key`.
   */
  exportForMove(open) {
    return this._serial(async (agent) => {
      if (!agent.hasVault()) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser');
      agent.tick(); // an overdue auto-lock happens first
      const file = agent.exportVault();
      await this._after();
      if (!file) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser');
      if (!open) {
        const own = this._locked ? null : agent.vaultKey();
        if (!own?.length) throw new PassError(ErrorCode.LOCKED, 'The vault in this browser is locked');
        const copy = new Uint8Array(own);
        own.fill?.(0);
        return { file, key: copy, vaultId: this._vaultId };
      }
      const { BrowserAgent } = await this._wasm();
      const fresh = new BrowserAgent(JSON.stringify(await this._config()));
      try {
        this._result(fresh.load(file));
        this._result(open(fresh));
        const key = fresh.vaultKey();
        if (!key?.length) throw new PassError(ErrorCode.INTERNAL, 'The vault in this browser did not open');
        const copy = new Uint8Array(key);
        key.fill?.(0);
        return { file, key: copy, vaultId: this._vaultId };
      } finally {
        try { fresh.lock(true); } catch { /* not open */ }
        try { fresh.takeEffects?.(); fresh.takeSave?.(); } catch { /* nothing kept */ }
        fresh.free?.();
      }
    });
  }

  deleteVault() {
    return this._serial(async (agent) => {
      const id = this._vaultId;
      const wasLocked = this._locked;
      try { agent.lock(true); } catch { /* no vault */ }
      agent.takeEffects();
      agent.takeSave();
      agent.free();
      this._agent = null;
      this._vaultId = null;
      this._meta = null;
      this._broken = null;
      this._unsaved = null;
      this._stashed = null;
      this._clearRetry();
      this._locked = true;
      this._stopTimers();
      await this._session.clear();
      await this._session.clearUnsaved?.().catch(() => {});
      if (id) await this._store.remove(id);
      if (!wasLocked) this._emit('lock_state', { locked: true });
      this._emit('vault_changed', {});
      return { deleted: !!id };
    });
  }

  /** Locks completely and drops the WebAssembly instance (switch to app mode). The vault stays in IndexedDB. */
  reset() {
    return this._serial(async (agent) => {
      try { agent.lock(true); } catch { /* no vault */ }
      await this._after();
      this._agent?.free();
      this._agent = null;
      this._vaultId = null;
      this._meta = null;
      this._broken = null;
      this._locked = true;
      this._stopTimers();
      await this._session.clear();
    }, { load: !!this._agent });
  }

  _serial(fn, { load = true } = {}) {
    const run = this._queue.then(async () => fn(load ? await this._ensure() : this._agent));
    this._queue = run.catch(() => {});
    return run;
  }

  async _ensure() {
    if (this._agent) return this._agent;
    const { BrowserAgent } = await this._wasm();
    const agent = new BrowserAgent(JSON.stringify(await this._config()));
    let record = null;
    try {
      record = await this._store.load();
    } catch (err) {
      this._log.error?.('[Passyble] could not read the browser vault', err);
      agent.free();
      throw new PassError(ErrorCode.INTERNAL, 'Could not read the vault in this browser');
    }
    this._agent = agent;
    this._generation += 1;
    this._locked = true;
    // A file IndexedDB refused is newer than the stored one of the same vault: open that one, or an edit made
    // now would be saved on top of the older copy.
    const pending = this._unsaved ?? (await this._session.loadUnsaved?.().catch(() => null)) ?? null;
    const candidates = [];
    const kept = pending && record?.id === pending.vaultId ? pending : null;
    if (pending?.file && (!record?.file || record.id === pending.vaultId)) candidates.push({ file: pending.file, pending });
    if (record?.file) candidates.push({ file: record.file, pending: null });
    for (const c of candidates) {
      const loaded = parse(agent.load(c.file));
      if (loaded.error) {
        this._log.error?.('[Passyble] the stored browser vault does not open', loaded.error.code);
        continue;
      }
      this._vaultId = loaded.result.vault_id;
      this._meta = { ...(record ? metaOf(record) : { createdAt: this._now(), backedUpAt: 0 }), ...(c.pending?.fields || {}) };
      const waiting = c.pending ?? kept;
      await this._loadDrafts(agent, this._vaultId, record, waiting);
      if ((c.pending || waiting?.drafts) && !this._unsaved) {
        this._unsaved = { vaultId: waiting.vaultId, file: c.pending?.file ?? null, fields: { ...(waiting.fields || {}) },
          ...(waiting.drafts ? { drafts: waiting.drafts } : {}) };
        this._stashed = this._unsaved;
      }
      break;
    }
    this._broken = null;
    if (record?.file && !this._vaultId) await this._noteBroken(record, 'damaged');
    // One from a newer Passyble may open since the extension was updated: the next unlock tells.
    else if (record?.id === this._vaultId && !this._unsaved?.file && isDamaged(record) && record.damaged.kind !== 'newer') await this._noteBroken(record, 'damaged');
    let restored = false;
    if (this._vaultId) {
      const kept = await this._session.load().catch(() => null);
      if (kept && kept.vaultId === this._vaultId) {
        const idle = Math.max(0, this._now() - kept.lastUseAt);
        const res = parse(agent.unlockWithKey(kept.key, idle));
        if (res.error) {
          await this._session.clear();
        } else {
          restored = true;
          this._sessionUseAt = kept.lastUseAt;
          agent.tick(); // locks if the auto-lock time passed meanwhile
        }
      }
    }
    await this._after({ restored });
    return agent;
  }

  async _after({ restored = false, fields = null } = {}) {
    const agent = this._agent;
    if (!agent) return;
    const file = agent.takeSave();
    // Always together: after a new master password the drafts open only with the vault file taken here.
    const drafts = this._takeDrafts(agent);
    if (file || drafts) {
      const before = this._unsaved?.vaultId === this._vaultId ? this._unsaved : null;
      const both = { ...(before?.drafts || {}), ...(drafts || {}) };
      this._unsaved = { vaultId: this._vaultId, file: file ?? before?.file ?? null, fields: { ...(before?.fields || {}), ...(fields || {}) },
        ...(Object.keys(both).length ? { drafts: both } : {}) };
    }
    await this._persist();
    let lockChange = null;
    let vaultChanged = false;
    for (const effect of parseEffects(agent.takeEffects())) {
      if (effect?.type === 'lock_state') lockChange = !!effect.locked;
      else if (effect?.type === 'vault_changed') vaultChanged = true;
      else if (effect?.type === 'copy' && typeof effect.text === 'string') this._emit('copy', { text: effect.text });
    }
    const wasLocked = this._locked;
    if (lockChange !== null) this._locked = lockChange;
    if (this._locked) {
      if (lockChange === true || this._sessionUseAt) {
        this._sessionUseAt = 0;
        await this._session.clear().catch(() => {});
      }
    } else {
      await this._keepSession(agent, lockChange === false && !restored);
    }
    this._schedule(agent);
    if (this._locked !== wasLocked && !(restored && !this._locked)) this._emit('lock_state', { locked: this._locked });
    if (vaultChanged) this._emit('vault_changed', {});
  }

  /** Writes the file waiting in _unsaved to IndexedDB; refused, it is kept and retried. Runs inside _serial only. */
  async _persist() {
    const pending = this._unsaved;
    if (!pending?.vaultId) return;
    try {
      await this._store.save(pending.vaultId, pending.file, this._now(), pending.fields, pending.drafts);
    } catch (err) {
      this._log.error?.('[Passyble] could not save the browser vault', err);
      if (this._stashed !== pending) await this._stash(pending);
      this._retryLater();
      return;
    }
    if (this._unsaved === pending) this._unsaved = null;
    if (pending.vaultId === this._vaultId) this._meta = { ...(this._meta || {}), ...pending.fields };
    this._clearRetry();
    if (this._stashed) {
      this._stashed = null;
      await this._session.clearUnsaved?.().catch(() => {});
    }
  }

  async _stash(pending) {
    try {
      try {
        await this._session.keepUnsaved?.(pending);
      } catch (err) {
        // Too much for the session's storage: the vault without the drafts.
        if (!pending.drafts || !pending.file) throw err;
        await this._session.keepUnsaved?.({ ...pending, drafts: null });
      }
      this._stashed = pending;
    } catch (err) {
      this._log.warn?.('[Passyble] could not keep the unsaved vault for this session either', err);
    }
  }

  _retryLater() {
    if (this._retryTimer) return;
    this._retryMs = Math.min(RETRY_MAX_MS, this._retryMs ? this._retryMs * 2 : RETRY_FIRST_MS);
    this._retryTimer = this._setTimeout(() => {
      this._retryTimer = null;
      // No instance is built: the refused file is all it needs (also after reset()).
      this._serial(async () => {
        await this._persist();
        if (this._agent) this._schedule(this._agent);
      }, { load: false }).catch((err) => this._log.warn?.('[Passyble] vault save retry failed', err));
    }, this._retryMs);
    this._retryTimer?.unref?.(); // Node (tests) only
  }

  _clearRetry() {
    if (this._retryTimer) this._clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this._retryMs = 0;
  }

  async _keepSession(agent, fresh) {
    const lastUseAt = this._now() - Math.max(0, Number(agent.idleMs()) || 0);
    if (!fresh && this._sessionUseAt && Math.abs(lastUseAt - this._sessionUseAt) < SESSION_SLACK_MS) return;
    const key = agent.vaultKey();
    if (!key || !this._vaultId) return;
    try {
      await this._session.save({ key, vaultId: this._vaultId, lastUseAt });
      this._sessionUseAt = lastUseAt;
    } catch (err) {
      this._log.warn?.('[Passyble] could not keep the vault key for this session', err);
    } finally {
      key.fill(0);
    }
  }

  _schedule(agent) {
    const ms = agent.nextTickMs();
    if (this._timer) this._clearTimeout(this._timer);
    this._timer = null;
    const due = ms !== undefined && ms !== null && Number.isFinite(ms);
    // A refused save keeps the alarm: it wakes a stopped service worker, which writes the kept copy.
    if (!due && !this._unsaved) {
      if (this._alarmAt) {
        this._alarmAt = 0;
        Promise.resolve(this._alarms?.clear?.(TICK_ALARM)).catch(() => {});
      }
      return;
    }
    const wait = due ? Math.max(0, ms) : 0;
    if (due) {
      this._timer = this._setTimeout(() => {
        this._timer = null;
        this.tick().catch((err) => this._log.warn?.('[Passyble] vault timer failed', err));
      }, wait + 25);
      this._timer?.unref?.(); // Node (tests) only
    }
    const at = this._now() + Math.max(wait, MIN_ALARM_MS) + 1000;
    if (this._alarms?.create && Math.abs(at - this._alarmAt) > 5000) {
      this._alarmAt = at;
      Promise.resolve(this._alarms.create(TICK_ALARM, { when: at })).catch(() => {});
    }
  }

  _stopTimers() {
    if (this._timer) this._clearTimeout(this._timer);
    this._timer = null;
    this._alarmAt = 0;
    Promise.resolve(this._alarms?.clear?.(TICK_ALARM)).catch(() => {});
  }

  _result(text) {
    const out = parse(text);
    if (out.error) throw toError(out.error);
    return out.result ?? {};
  }

  _allocId() {
    const id = this._nextId;
    this._nextId = id >= 0x7fffffff ? 1 : id + 1;
    return id;
  }

  _emit(event, data) {
    for (const fn of this._listeners.get(event) ?? []) {
      try { fn(data); } catch (err) { this._log.error?.('[Passyble] event listener failed', err); }
    }
  }
}

function parse(text) {
  try {
    const out = JSON.parse(text);
    return out && typeof out === 'object' ? out : { error: { code: 'internal', message: 'No answer' } };
  } catch {
    return { error: { code: 'internal', message: 'Unreadable answer' } };
  }
}

function metaOf(record) {
  const { file, prev, prevAt, aside, damaged, id, drafts, draftsBad, ...rest } = record || {};
  return { createdAt: 0, backedUpAt: 0, ...rest, aside: asideOf(record) };
}

/** What the pages show of the files kept aside: when each was saved. */
function asideOf(record) {
  return (record?.aside || []).map((a) => ({ at: a.at, size: a.file?.length || 0 }));
}

function parseEffects(text) {
  try {
    const list = JSON.parse(text || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function toError(error) {
  return new PassError(typeof error?.code === 'string' ? error.code : ErrorCode.INTERNAL,
    typeof error?.message === 'string' ? error.message : undefined);
}

/** Stored bytes for the WebAssembly's optional argument (`undefined`: there are none). */
function filled(bytes) {
  return bytes?.length ? bytes : undefined;
}

/** A grant token for the WebAssembly's optional argument (`undefined`: none). */
function grantArg(grant) {
  return typeof grant === 'string' && grant ? grant : undefined;
}
