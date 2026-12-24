// Stand-in for the browser vault's WebAssembly glue (src/wasm/pass_wasm.js): the same exports and JSON
// envelopes as pass-wasm's BrowserAgent, with a plain JSON vault (no crypto). Used when a test sets
// `globalThis.__passFakeWasm` before importing the background, and whenever src/wasm/ isn't built.
const enc = new TextEncoder();
const dec = new TextDecoder();
let kdfCalls = 0;

export const fakeStats = { get kdfCalls() { return kdfCalls; }, instances: 0, masterChecks: 0, masterNames: null, keysFreed: 0, approvedFreed: 0 };

export default async function init() { return {}; }
export function initSync() { return {}; }
export function setKdf() {}

// The core's catalog keys the extension tells apart, by their English text (the real one knows every language).
const FAKE_CORE_TEXTS = {
  'share.waiting_update': /quantum-resistant shared vault again/i,
  'share.needs_update': /uses an older Passyble/i,
  'account_key.approver_outdated': /runs an older Passyble/i,
};
export const fakeLanguage = { tag: null };
export function coreMessageIs(message, key) { return !!FAKE_CORE_TEXTS[key]?.test(String(message)); }
export function setLanguage(tag) { fakeLanguage.tag = tag ?? null; }

// One Passyble password, test-only: a Secret Key is `P1-` and 30 of [0-9A-Z] in groups of five; a password wrap's `ct`
// is `pw:<hash of password, Secret Key and salt>:<AK hex>`, sealed keys' `sealed:<enc_pub>:<AK hex>:<Secret Key>`;
// an `ak_id` is `ak-<account>-<first 12 hex of AK>`. Errors throw `"<code>: <message>"` as the real bindings do.
const fnv = (text) => {
  let h = 0x811c9dc5;
  for (const c of String(text)) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
};
const thrown = (code, message = code) => new Error(`${code}: ${message}`);
const unhex = (h) => new Uint8Array(String(h).match(/../g).map((x) => parseInt(x, 16)));

export function fakeAkId(account, akHex) { return `ak-${account}-${String(akHex).slice(0, 12)}`; }

function readSk(text) {
  const body = String(text ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/^P1/, '');
  if (!/^[0-9A-Z]{30}$/.test(body)) return null;
  return `P1-${body.match(/.{5}/g).join('-')}`;
}

export function secretKeyText(text) {
  const sk = readSk(text);
  return sk ? ok({ text: sk }) : err('invalid_params', 'This is not a Secret Key');
}

const accessOf = (v) => (v?.account
  ? { kind: 'account', account: v.account.account, ak_id: v.account.ak_id, account_recovery: false }
  : { kind: 'password', account: null, ak_id: null, account_recovery: false });

export function vaultFileAccess(file) {
  try {
    const v = JSON.parse(dec.decode(file));
    if (!v?.id) throw new Error('no');
    return ok(accessOf(v));
  } catch {
    return err('invalid_params', 'This is not a Passyble vault file');
  }
}

/** The `WIFI:` text (pass-core `wifi_qr_text`, without escaping): enough for the tests to see what went in. */
export function wifiQrPayload(ssid, password, security, hidden) {
  return `WIFI:T:${security === 'none' ? 'nopass' : 'WPA'};S:${ssid};${password ? `P:${password};` : ''}${hidden ? 'H:true;' : ''};`;
}

export const fakeQr = { last: null };

export function qrSvgPath(text) {
  fakeQr.last = text;
  return text ? ok({ size: 29, path: `M4 4h1v1h-1z` }) : err('invalid_params');
}

/** A linked vault file (the fake's JSON) for `account` and the AK `akHex`. */
export function fakeLinkedVaultFile(account, akHex, logins = []) {
  return enc.encode(JSON.stringify({
    id: `vault-linked-${fnv(account + akHex)}`, keyHex: hex(keyOf(`vk:${akHex}`)),
    account: { account, ak_id: fakeAkId(account, akHex) }, logins, cards: [],
  }));
}

export class AccountPassword {
  constructor(password, secretKey, salt, kdfJson) {
    let kdf;
    try { kdf = JSON.parse(kdfJson); } catch { throw thrown('invalid_params', 'kdf'); }
    if (kdf?.alg !== 'argon2id' || !(kdf.m_kib >= 65536) || !(kdf.t >= 3)) throw thrown('invalid_params', 'unsafe parameters');
    const sk = readSk(secretKey);
    if (!sk) throw thrown('invalid_params', 'This is not a Secret Key');
    kdfCalls++;
    this._h = fnv(`${password}|${sk}|${salt}`);
  }
  signIn(email, nonce, device, platform) { return `sig:${this._h}:${email}:${nonce}:${device}:${platform}`; }
  openAccountKey(account, akId, wrapJson) {
    const w = JSON.parse(wrapJson);
    const m = /^pw:([0-9a-f]{8}):([0-9a-f]{64})$/.exec(String(w?.ct || ''));
    if (!m || m[1] !== this._h) throw thrown('wrong_password', 'Check your Passyble password and Secret Key');
    return AccountKey.fromBytes(account, unhex(m[2]), akId);
  }
  free() {}
}

export class AccountKey {
  static fromBytes(account, bytes, akId) {
    const akHex = hex(bytes);
    if (fakeAkId(account, akHex) !== akId) throw thrown('invalid_params', 'not this account key');
    const k = new AccountKey();
    k._account = account;
    k._hex = akHex;
    return k;
  }
  account() { return this._account; }
  akId() { return fakeAkId(this._account, this._hex); }
  passwordWrap(password) { return JSON.stringify({ nonce: 'n', ct: `pw:${password._h}:${this._hex}` }); }
  free() { fakeStats.keysFreed++; }
}

let approvalSeq = 0;

export class DeviceApprovalKeys {
  constructor(id = `${Date.now().toString(16)}${++approvalSeq}`, v2 = false) { this._id = id; this._v2 = v2; }
  /** A v2 key set (quantum-resistant): the request carries kemPub() and kh(). */
  static newV2() { return new DeviceApprovalKeys(undefined, true); }
  static restore(secret) {
    const m = /^dak(2?)-(.+)$/.exec(String(secret));
    if (!m) throw thrown('invalid_params', 'damaged');
    return new DeviceApprovalKeys(m[2], m[1] === '2');
  }
  secret() { return `dak${this._v2 ? '2' : ''}-${this._id}`; }
  encPub() { return `enc-${this._id}`; }
  kemPub() { return this._v2 ? `kem-${this._id}` : undefined; }
  kh() { return this._v2 ? `kh-${this._id}` : undefined; }
  isV2() { return this._v2; }
  commitment() { return `com-${this._id}`; }
  reveal() { return `rn-${this._id}`; }
  approvalQr(requestId) {
    return this._v2 ? `passyble:approve/v2?id=${encodeURIComponent(requestId)}&kh=${this.kh()}&r=${this.reveal()}`
      : `passyble:approve/v1?id=${encodeURIComponent(requestId)}&k=${this.encPub()}&r=${this.reveal()}`;
  }
  code(requestId, account, rA) { return fakeApprovalCode(requestId, account, this.encPub(), rA); }
  /** An X-Wing seal (`enc: "xwing"`) opens only for a v2 key set; a classic one (0.1.4 approver) opens with quantumResistant false. */
  open(requestId, account, akId, rA, sealedJson) {
    const sealed = JSON.parse(sealedJson);
    const m = /^sealed:([^:]+):([0-9a-f]{64}):(.+)$/.exec(String(sealed?.ct || ''));
    if (!m || m[1] !== this.encPub() || !rA) throw thrown('invalid_params', "The keys don't match");
    const quantum = sealed.enc === 'xwing';
    if (quantum && !this._v2) throw thrown('invalid_params', "The keys don't match");
    if (!quantum && sealed.enc === 'outdated') throw thrown('invalid_params', 'the other device runs an older Passyble. Update it, then try again');
    return new ApprovedKeys(AccountKey.fromBytes(account, unhex(m[2]), akId), m[3], quantum);
  }
  free() {}
}

export class ApprovedKeys {
  constructor(ak, sk, quantum = false) { this._ak = ak; this._sk = sk; this._quantum = quantum; }
  /** The arrived account key's fingerprint, as Settings shows it on the approving device (the fake's). */
  fingerprint() { return fakeAkFingerprint(this._ak._hex); }
  accountKey() { return this._ak; }
  secretKey() { return this._sk; }
  quantumResistant() { return this._quantum; }
  free() { fakeStats.approvedFreed++; }
}

/** The fake's account key fingerprint of `akHex` (`ABCD-EF01-...`). */
export function fakeAkFingerprint(akHex) {
  return String(akHex).slice(0, 16).toUpperCase().match(/.{4}/g).join('-');
}

/** The 6 digits both screens show (the fake's). */
export function fakeApprovalCode(requestId, account, encPub, rA) {
  return String(parseInt(fnv(`${requestId}|${account}|${encPub}|${rA}`), 16) % 1_000_000).padStart(6, '0');
}

/**
 * What an approving device seals for `encPub` (the fake's `{ enc, ct }`): X-Wing by default (a 0.2 approver),
 * `{ classic: true }` as a 0.1.4 approver, `{ outdated: true }` once the core refuses classic seals (0.3).
 */
export function fakeSealFor(encPub, akHex, secretKey, { classic = false, outdated = false } = {}) {
  return { enc: outdated ? 'outdated' : classic ? 'e' : 'xwing', ct: `sealed:${encPub}:${akHex}:${secretKey}` };
}

const COMMON = ['password', 'qwerty', 'iloveyou', 'dragon', 'monkey', 'letmein', 'sunshine', 'football'];

export function checkMasterPassword(password, namesJson) {
  fakeStats.masterChecks++;
  const pw = String(password ?? '');
  let names = [];
  try { names = JSON.parse(namesJson); } catch { names = []; }
  names = Array.isArray(names) ? names.filter((n) => typeof n === 'string') : [];
  fakeStats.masterNames = names;
  const answer = (o) => JSON.stringify({ ok: false, score: 0, label: '', entropy_bits: 0, issues: [], name: '', min_length: 12, ...o });
  if (!pw) return answer({});
  const lower = pw.toLowerCase();
  const issues = [];
  let name = '';
  if ([...pw].length < 12) issues.push('too_short');
  if (COMMON.includes(lower.replace(/[^a-z]+$/, ''))) {
    issues.push('common');
  } else {
    const parts = names.flatMap((n) => n.toLowerCase().split(/[^a-z0-9]+/)).filter((p) => p.length >= 4);
    name = parts.find((p) => lower.includes(p)) || '';
    if (name) issues.push('contains_name');
    if (/(.)\1\1/.test(pw) || /abcd|1234|qwer|asdf/.test(lower)) issues.push('pattern');
    if (name || issues.includes('pattern') || new Set(pw).size < 8) issues.push('guessable');
  }
  const bits = Math.round(new Set(pw).size * 4.5 + pw.length);
  if (issues.length) return answer({ score: Math.min(2, Math.floor(bits / 30)), label: ['very_weak', 'weak', 'fair'][Math.min(2, Math.floor(bits / 30))], entropy_bits: bits, issues, name });
  const strong = pw.length >= 20;
  return answer({ ok: true, score: strong ? 4 : 3, label: strong ? 'strong' : 'good', entropy_bits: Math.max(60, bits) });
}

/** `draftMerge` of the core, whole parts only. */
export function draftMerge(draft, current) {
  const { base, mine } = JSON.parse(draft);
  const item = JSON.parse(current);
  const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
  const conflicts = [];
  for (const k of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (same(item[k], mine[k])) continue;
    if (!same(item[k], base[k])) conflicts.push(k);
    else if (mine[k] === undefined) delete item[k];
    else item[k] = mine[k];
  }
  return ok({ item, conflicts });
}

const keyOf = (password) => {
  kdfCalls++;
  const k = new Uint8Array(32);
  const b = enc.encode(`k:${password}`);
  for (let i = 0; i < b.length; i++) k[i % 32] = (k[i % 32] * 31 + b[i]) & 0xff;
  return k;
};
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const ok = (result) => JSON.stringify({ result });
const TYPED = ['note', 'card', 'identity', 'ssh_key', 'api_credential', 'bank_account', 'passport', 'driver_licence', 'wifi', 'software_licence', 'crypto_wallet'];
const err = (code, message = code) => JSON.stringify({ error: { code, message } });
let grantSeq = 0;
/** Every BrowserAgent made, so a test can reach the vault the background holds. */
export const fakeAgents = [];

export class BrowserAgent {
  constructor(config) {
    const cfg = JSON.parse(config);
    if (!cfg.device_id) throw new Error('device_id');
    this.cfg = { auto_lock_secs: 900, verify_each_fill: false, keep_list: true, ...cfg };
    this.vault = null;     // { id, keyHex, logins: [...], cards: [...] } while loaded
    this.unlocked = false;
    this.soft = null;      // the list kept by a soft lock
    this.effects = [];
    this.saved = null;
    this.lastUse = Date.now();
    this.saveDueAt = 0;
    this.grants = new Set();
    this.freed = false;
    this.kept = { drafts: [], generated: [] }; // the drafts file: { vault_id, key, drafts, generated }
    this.keptFile = null;  // what loadDrafts got, opened with the vault
    this.keptOut = null;
    this.badOut = null;
    this.keptLoaded = false;
    fakeStats.instances++;
    fakeAgents.push(this);
  }

  free() { this.freed = true; }
  hasVault() { return !!this.vault; }
  idleMs() { return Math.max(0, Date.now() - this.lastUse); }
  takeEffects() { const out = JSON.stringify(this.effects); this.effects = []; return out; }
  takeSave() { const s = this.saved; this.saved = null; return s ?? undefined; }

  // ---- The drafts file (wasm/src/drafts.rs), without its limits: a form's parts are compared one by one ----
  loadDrafts(file, bad) {
    if (this.keptOut) return err('invalid_state');
    this.keptFile = { file, bad };
    this.keptLoaded = true;
    return ok({});
  }
  takeDrafts() {
    if (!this.keptLoaded) throw new Error('not_loaded');
    const out = this.keptOut;
    this.keptOut = null;
    return out ?? undefined;
  }
  takeDamagedDrafts() { const out = this.badOut; this.badOut = null; return out ?? undefined; }
  _readKept() {
    for (const [name, file] of Object.entries(this.keptFile || {})) {
      if (!file) continue;
      try {
        const got = JSON.parse(dec.decode(file));
        if (got.vault_id !== this.vault.id || got.key !== this.vault.keyHex) throw new Error('other key');
        this.kept = { drafts: got.drafts, generated: got.generated };
        if (name === 'bad') this.badOut = new Uint8Array();
      } catch {
        if (name === 'file') { this.badOut = file; this.keptOut = new Uint8Array(); }
      }
    }
    this.keptFile = null;
  }
  _keep() {
    const some = this.kept.drafts.length + this.kept.generated.length;
    this.keptOut = some ? enc.encode(JSON.stringify({ vault_id: this.vault.id, key: this.vault.keyHex, ...this.kept })) : new Uint8Array();
    return ok({});
  }
  _of(shared) { return shared ? shared.vault_id : this.vault.id; }
  draftPut(json, shared) {
    if (!this.unlocked) return err('locked');
    const d = JSON.parse(json);
    const blank = (v) => v === undefined || v === '' || JSON.stringify(v) === '[]' || JSON.stringify(v) === '{}';
    const keys = [...new Set([...Object.keys(d.base), ...Object.keys(d.mine)])]
      .filter((k) => !(blank(d.base[k]) && blank(d.mine[k])) && JSON.stringify(d.base[k]) !== JSON.stringify(d.mine[k]));
    const part = (o) => Object.fromEntries(keys.filter((k) => !blank(o[k])).map((k) => [k, o[k]]));
    const vault_id = this._of(shared);
    const old = this.kept.drafts.find((x) => (d.item_id ? x.item_id === d.item_id && x.vault_id === vault_id : !x.item_id && x.id === d.id));
    this.kept.drafts = this.kept.drafts.filter((x) => x !== old);
    const id = old?.id ?? `draft-${++grantSeq}`;
    if (keys.length) this.kept.drafts.unshift({ id, vault_id, item_id: d.item_id, kind: d.kind, title: d.title, changed_at: Date.now(), base: part(d.base), mine: part(d.mine) });
    if (keys.length || old) this._keep();
    return ok({ id: keys.length ? id : null });
  }
  drafts(shared) {
    if (!this.unlocked) return err('locked');
    const items = [...this.vault.logins, ...this._typed()];
    return ok({ drafts: this.kept.drafts.filter((d) => d.vault_id === this._of(shared) && (shared || !d.item_id || items.some((i) => i.id === d.item_id)))
      .map(({ base, mine, ...rest }) => ({ ...rest, item_title: items.find((i) => i.id === rest.item_id)?.title || '', base_changed: true })) });
  }
  draftOpen(id, shared, grant) {
    if (!this.unlocked) return err('locked');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    const d = this.kept.drafts.find((x) => x.id === id && x.vault_id === this._of(shared));
    return d ? ok({ summary: { ...d }, base_updated_at: 0, base: d.base, mine: d.mine }) : err('not_found');
  }
  draftDiscard(id) {
    if (!this.unlocked) return err('locked');
    this.kept.drafts = this.kept.drafts.filter((d) => d.id !== id);
    return this._keep();
  }
  draftsDropVaults(json) {
    if (!this.unlocked) return err('locked');
    const ids = JSON.parse(json);
    this.kept.drafts = this.kept.drafts.filter((d) => !ids.includes(d.vault_id));
    return this._keep();
  }
  /** What `generate.used` and `generate.copy` do in the core. */
  _generated(password, site) {
    this.kept.generated = [{ id: `gen-${++grantSeq}`, password, site, at: Date.now() }, ...this.kept.generated.filter((g) => g.password !== password)];
    this._keep();
  }
  generatedList() {
    if (!this.unlocked) return err('locked');
    return ok({ generated: this.kept.generated.map(({ password, ...g }) => {
      const has = this.vault.logins.find((l) => l.password === password);
      return { ...g, length: password.length, source: 'page', saved_in: has ? { vault_id: this.vault.id, item_id: has.id, title: has.title } : null };
    }) });
  }
  generatedSaved(shared) {
    const at = (g) => shared?.logins.find((l) => l.password === g.password);
    return ok({ saved: this.kept.generated.filter(at).map((g) => ({ id: g.id, vault_id: shared.vault_id, item_id: at(g).id, title: at(g).title })) });
  }
  generatedPassword(id, grant) {
    if (!this.unlocked) return err('locked');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    const g = this.kept.generated.find((x) => x.id === id);
    return g ? ok({ password: g.password }) : err('not_found');
  }
  generatedDelete(id) {
    if (!this.unlocked) return err('locked');
    this.kept.generated = this.kept.generated.filter((g) => g.id !== id);
    return this._keep();
  }
  generatedClear() { if (!this.unlocked) return err('locked'); this.kept.generated = []; this.badOut = new Uint8Array(); return this._keep(); }

  vaultKey() { return this.unlocked ? new Uint8Array(this.vault.keyHex.match(/../g).map((h) => parseInt(h, 16))) : undefined; }

  nextTickMs() {
    if (this.saveDueAt) return Math.max(0, this.saveDueAt - Date.now());
    if (!this.unlocked) return undefined;
    return Math.max(0, this.cfg.auto_lock_secs * 1000 - this.idleMs());
  }

  tick() {
    if (this.saveDueAt && Date.now() >= this.saveDueAt) { this.saveDueAt = 0; this._write(); }
    if (this.unlocked && this.idleMs() >= this.cfg.auto_lock_secs * 1000) this._lock(false);
  }

  _write() { this.saved = enc.encode(JSON.stringify(this.vault)); }
  _changed() { this._write(); this.effects.push({ type: 'vault_changed' }); }
  _grant() { const g = `grant-${++grantSeq}-${'x'.repeat(30)}`; this.grants.add(g); return g; }
  _open() {
    this.unlocked = true;
    this._readKept();
    this.soft = null;
    this.lastUse = Date.now();
    this.effects.push({ type: 'lock_state', locked: false });
  }

  _lock(completely) {
    if (!this.vault) return;
    const was = this.unlocked;
    if (this.saveDueAt) { this.saveDueAt = 0; this._write(); }
    if (completely || !this.cfg.keep_list) this.soft = null;
    else if (was) this.soft = this.vault.logins.map(({ password, totp, ...rest }) => rest);
    this.unlocked = false;
    this.grants.clear();
    if (was) this.effects.push({ type: 'lock_state', locked: true });
  }

  create(password) {
    if (this.vault) return err('invalid_state');
    if (!password) return err('invalid_params');
    this.vault = { id: `vault-${Math.random().toString(16).slice(2)}`, keyHex: hex(keyOf(password)), logins: [], cards: [{ id: 'card1', title: 'Visa', last4: '4242', number: '4242424242424242', security_code: '123' }] };
    this._write();
    this.keptLoaded = true;
    this._open();
    return ok({ vault_id: this.vault.id, grant: this._grant() });
  }

  load(file) {
    if (this.unlocked) return err('invalid_state');
    try {
      const v = JSON.parse(dec.decode(file));
      if (!v?.id || !v.keyHex) throw new Error('no');
      this.vault = v;
      this.soft = null;
      return ok({ vault_id: v.id });
    } catch {
      return err('invalid_params', 'This is not a Passyble vault file');
    }
  }

  unlock(password) {
    if (!this.vault) return err('no_vault');
    if (this.vault.damaged) return err('internal', 'vault file is corrupt: an item'); // as the core words it
    if (this.vault.account) return err('invalid_params', 'This vault opens with your Passyble password');
    if (hex(keyOf(password)) !== this.vault.keyHex) return err('wrong_password', 'Wrong master password. Check Caps Lock and try again.');
    this._open();
    return ok({ locked: false, grant: this._grant() });
  }

  // A linked vault carries `account: { account, ak_id }`.
  vaultAccess() {
    if (!this.vault) return err('no_vault');
    return ok(accessOf(this.vault));
  }

  unlockWithAccountKey(ak) {
    if (!this.vault) return err('no_vault');
    const link = this.vault.account;
    if (!link) return err('invalid_params', 'This vault is not linked to a Passyble account');
    if (link.account !== ak.account() || link.ak_id !== ak.akId()) return err('invalid_params', 'Linked to another account key');
    this._open();
    return ok({ locked: false, grant: this._grant() });
  }

  verifyAccountKey(ak) {
    if (!this.unlocked) return err('locked');
    const link = this.vault.account;
    if (!link || link.account !== ak.account() || link.ak_id !== ak.akId()) return err('wrong_password');
    return ok({ grant: this._grant() });
  }

  unlockWithKey(key, idle) {
    if (!this.vault) return err('no_vault');
    if (hex(key) !== this.vault.keyHex) return err('wrong_password');
    key.fill(0);
    this._open();
    this.lastUse = Date.now() - idle;
    return ok({ locked: false });
  }

  verifyPassword(password) {
    if (!this.unlocked) return err('locked');
    if (hex(keyOf(password)) !== this.vault.keyHex) return err('wrong_password');
    return ok({ grant: this._grant() });
  }

  lock(completely) { this._lock(!!completely); return ok({ locked: true }); }

  // A quarantined copy is a login with `quarantined: true` and its version in `qv`.
  _copy(id) {
    const l = this.vault.logins.find((x) => x.id === id);
    return l?.quarantined ? l : null;
  }

  quarantine(id) {
    if (!this.vault) return err('no_vault');
    if (!this.unlocked) return err('locked');
    const l = this._copy(id);
    if (!l) return ok({ id, quarantined: false });
    return ok({ id, quarantined: true, version: l.qv || 'v1', kind: 'login', title: l.title, username: l.username || '',
      urls: l.url ? [l.url] : [] });
  }

  acceptQuarantined(id, version) {
    if (!this.unlocked) return err('locked');
    const l = this._copy(id);
    if (!l) return err('not_found', 'no such copy');
    if (version !== (l.qv || 'v1')) return ok({ kept: false, changed: true });
    delete l.quarantined;
    delete l.qv;
    l.title = l.title.replace(/ \(conflict\)$/, '');
    this._changed();
    return ok({ kept: true, id, title: l.title });
  }

  deleteQuarantined(id, grant) {
    if (!this.unlocked) return err('locked');
    if (!this._copy(id)) return err('not_found', 'no such copy');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    this.vault.logins = this.vault.logins.filter((x) => x.id !== id);
    this._changed();
    return ok({ deleted: true });
  }

  // The typed kinds (SSH keys, Wi-Fi networks...): `vault.typed` holds { id, kind, title, notes, username, password, urls,
  // favorite, data }. The fake checks only what the background relies on.
  _typed() { return (this.vault.typed ??= []); }

  getTypedItem(id, grant) {
    if (!this.unlocked) return err('locked');
    const item = this._typed().find((x) => x.id === id);
    if (!item) return err('not_found', 'no such item');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    return ok({ ...structuredClone(item), attachments: 0 });
  }

  saveTypedItem(json, grant) {
    if (!this.unlocked) return err('locked');
    const e = JSON.parse(json);
    if (!TYPED.includes(e.kind)) return err('invalid_params', 'not a typed kind');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    let item = e.id ? this._typed().find((x) => x.id === e.id) : null;
    if (e.id && !item) return err('not_found', 'no such item');
    if (item && item.kind !== e.kind) return err('invalid_params', "the type of an item can't change");
    if (!item) {
      item = { id: `typed-${this._typed().length + this._trash().length + 1}`, kind: e.kind, title: '', notes: '', username: '', password: '', urls: [], favorite: false, data: {} };
      this._typed().push(item);
    }
    for (const k of ['title', 'notes', 'username', 'password', 'urls', 'favorite']) if (e[k] !== undefined) item[k] = e[k];
    Object.assign(item.data, e.data || {});
    if (!item.title) item.title = item.data.ssid || item.data.bank_name || '';
    if (!item.title) return err('invalid_params', 'title');
    this._changed();
    return ok({ id: item.id, kind: item.kind, title: item.title });
  }

  deleteTypedItem(id, grant) {
    if (!this.unlocked) return err('locked');
    const item = this._typed().find((x) => x.id === id);
    if (!item) return err('not_found');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    this.vault.typed = this._typed().filter((x) => x.id !== id);
    this._trash().push({ item, to: 'typed' });
    this._changed();
    return ok({ deleted: true });
  }

  // Logins of whatever site (wasm/src/edit.rs) and the trash: `vault.trash` holds { item, to } of what was deleted.
  _trash() { return (this.vault.trash ??= []); }
  _login(id, grant, use) {
    if (!this.unlocked) return err('locked');
    const l = this.vault.logins.find((x) => x.id === id);
    if (!l) return err('not_found');
    if (this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    return use(l);
  }
  getLogin(id, grant) {
    return this._login(id, grant, (l) => ok({ id, title: l.title, username: l.username, password: l.password, urls: l.url ? [l.url] : [],
      url_rules: [], notes: '', totp: null, read_only: false }));
  }
  getLoginCode(id, grant) { return this._login(id, grant, (l) => (l.has_totp ? ok({ code: '123456', remaining_secs: 20 }) : err('not_found'))); }
  saveLogin(id, json, grant) {
    return this._login(id, grant, (l) => { Object.assign(l, JSON.parse(json)); this._changed(); return ok({ id, title: l.title }); });
  }
  deleteLogin(id, grant) {
    return this._login(id, grant, (item) => {
      this.vault.logins = this.vault.logins.filter((x) => x !== item);
      this._trash().push({ item, to: 'logins' });
      this._changed();
      return ok({ deleted: true });
    });
  }
  totpPreview(text) { return /^[A-Z2-7]{16,}$/i.test(text) ? ok({ code: '123456', remaining_secs: 20 }) : err('invalid_params', '2FA secret is not valid'); }
  trash() {
    if (!this.unlocked) return err('locked');
    return ok({ items: this._trash().map(({ item }) => ({ id: item.id, kind: item.kind || 'login', title: item.title, detail: item.username || '',
      trashed_at: 1, purge_at: 2 })), retention_ms: 2_592_000_000 });
  }
  _fromTrash(id, use) {
    if (!this.unlocked) return err('locked');
    const found = this._trash().find((x) => x.item.id === id);
    if (!found) return err('not_found');
    this.vault.trash = this._trash().filter((x) => x !== found);
    const res = use(found);
    this._changed();
    return res;
  }
  restoreTrashed(id) {
    return this._fromTrash(id, ({ item, to }) => { this.vault[to].push(item); return ok({ restored: true, id, kind: item.kind || 'login', title: item.title }); });
  }
  purgeTrashed(id, grant) {
    if (this.unlocked && this.cfg.verify_each_fill && !(grant && this.grants.delete(grant))) return err('verification_required');
    return this._fromTrash(id, () => ok({ purged: true }));
  }

  // Breach watch: one range per login with a password, prefix `PFX` + its index; a body with `FOUND` finds it.
  _bw() { return (this.vault.breach ??= { enabled: false, checked: {}, found: {}, notified: {} }); }
  breachWatchEnabled() { return this.unlocked ? ok({ enabled: this._bw().enabled }) : err('locked'); }
  setBreachWatchEnabled(on) {
    if (!this.unlocked) return err('locked');
    this._bw().enabled = !!on;
    this._write();
    return ok({ enabled: !!on });
  }
  breachWatchPlan(now, max) {
    if (!this.unlocked) return err('locked');
    const bw = this._bw();
    if (!bw.enabled) return ok({ checks: [] });
    const checks = this.vault.logins.filter((l) => l.password).map((l, i) => ({ prefix: `ABC${String(i).padStart(2, '0')}`, item_ids: [l.id] }))
      .filter((c) => !bw.checked[c.prefix]).slice(0, max);
    return ok({ checks });
  }
  breachWatchRecord(prefix, body, now) {
    if (!this.unlocked) return err('locked');
    const bw = this._bw();
    if (!/^[0-9A-Z]{5}$/.test(prefix)) return err('invalid_params', 'bad prefix');
    bw.checked[prefix] = now;
    const login = this.vault.logins.filter((l) => l.password)[Number(prefix.slice(3))];
    const found = body.includes('FOUND') && login && !bw.found[login.id];
    if (found) bw.found[login.id] = { item_id: login.id, title: login.title, count: 3, checked_at: now };
    this._write();
    return ok({ new_alerts: found ? 1 : 0 });
  }
  breachWatchRecordError(prefix, now) {
    if (!this.unlocked) return err('locked');
    (this._bw().errors ??= []).push([prefix, now]);
    this._bw().checked[prefix] = now;
    this._write();
    return ok({});
  }
  breachWatchAlerts() {
    if (!this.unlocked) return err('locked');
    const bw = this._bw();
    return ok({ alerts: Object.values(bw.found).filter((a) => !bw.notified[a.item_id]) });
  }
  breachWatchMarkNotified(ids) {
    if (!this.unlocked) return err('locked');
    for (const id of JSON.parse(ids)) this._bw().notified[id] = true;
    this._write();
    return ok({});
  }
  breachWatchFound() { return this.unlocked ? ok({ found: Object.values(this._bw().found) }) : err('locked'); }
  breachWatchNextDue(now) { return this.unlocked ? ok({ next_due: this._bw().enabled ? now : null }) : err('locked'); }

  setOptions(json) {
    const o = JSON.parse(json);
    for (const k of Object.keys(o)) if (!['auto_lock_secs', 'keep_list', 'verify_each_fill'].includes(k)) return err('invalid_params');
    Object.assign(this.cfg, o);
    return ok({});
  }

  exportVault() {
    if (!this.vault) return undefined;
    if (this.saveDueAt) { this.saveDueAt = 0; this._write(); this.saved = null; }
    return enc.encode(JSON.stringify(this.vault));
  }

  handle(line) {
    const req = JSON.parse(line);
    const out = (body) => JSON.stringify({ id: req.id, ...JSON.parse(body) });
    const grant = typeof req.grant === 'string' && this.grants.delete(req.grant);
    const p = req.params || {};
    const m = req.method;
    if (m === 'status') {
      return out(ok({ features: ['edit', 'notes.create', 'notes.list', 'logins.search', 'locked.list', 'unlock.inline', 'lock', 'cards', 'identities', 'generate.username', 'generate.email', 'password.check', 'vault.browser'],
        locked: !this.unlocked, soft_locked: !this.unlocked && !!this.soft, vault: !!this.vault, version: '0.1.0' }));
    }
    if (!this.vault) return out(err('no_vault', 'There is no vault in this browser yet'));
    if (m === 'unlock') return out(err('cancelled'));
    if (['totp.popup', 'app.show_item', 'server.pair'].includes(m)) return out(err('not_supported'));
    if (m === 'unlock.options') return out(ok({ hello: false, locked: !this.unlocked, password: true }));
    if (m === 'unlock.password') {
      const r = JSON.parse(this.unlock(p.password));
      if (r.result) delete r.result.grant;
      return out(JSON.stringify(r));
    }
    if (m === 'lock') { this._lock(false); return out(ok({ locked: true })); }
    const host = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
    if (m === 'logins.find') {
      if (!this.unlocked) return this.soft ? out(ok({ items: this.soft.filter((l) => host(l.url) === host(p.url)), locked: true, pending_otp: null })) : out(err('locked', 'Vault is locked'));
      return out(ok({ items: this.vault.logins.filter((l) => host(l.url) === host(p.url)).map(({ password, totp, ...rest }) => rest), locked: false, pending_otp: null }));
    }
    if (!this.unlocked) return out(err('locked', 'Vault is locked'));
    this.lastUse = Date.now();
    const login = (id) => this.vault.logins.find((l) => l.id === id);
    const needsCheck = () => this.cfg.verify_each_fill && !grant;
    switch (m) {
      case 'logins.save': {
        const same = p.username && this.vault.logins.find((l) => l.url && host(l.url) === host(p.url) && l.username === p.username);
        if (p.only_new && same && same.password !== p.password) return out(err('already_exists'));
        const id = `login-${this.vault.logins.length + 1}-${this.cfg.device_id.slice(0, 8)}`;
        this.vault.logins.push({ id, title: host(p.url), username: p.username || '', password: p.password, url: p.url, has_totp: false, has_passkey: false });
        this._changed();
        return out(ok({ id }));
      }
      case 'logins.create': {
        const id = `login-${this.vault.logins.length + 1}-${this.cfg.device_id.slice(0, 8)}`;
        const f = p.fields || {};
        this.vault.logins.push({ id, title: f.title || host(p.url), username: f.username || '', password: f.password || '', url: p.url, has_totp: false, has_passkey: false });
        this._changed();
        return out(ok({ id, title: f.title || host(p.url) }));
      }
      case 'logins.update': {
        const l = login(p.id);
        if (!l) return out(err('not_found'));
        Object.assign(l, p.fields || {});
        this._changed();
        return out(ok({ id: l.id, title: l.title }));
      }
      case 'logins.delete': {
        const i = this.vault.logins.findIndex((l) => l.id === p.id);
        if (i < 0) return out(err('not_found'));
        this._trash().push({ item: this.vault.logins.splice(i, 1)[0], to: 'logins' });
        this._changed();
        return out(ok({ deleted: true }));
      }
      case 'logins.save_check': return out(ok({ action: this.vault.logins.some((l) => l.password === p.password && host(l.url) === host(p.url)) ? 'none' : 'save_new' }));
      case 'logins.fill': {
        const l = login(p.id);
        if (!l) return out(err('not_found'));
        if (host(l.url) !== host(p.url)) return out(err('url_mismatch'));
        if (needsCheck()) return out(err('verification_required', "Confirm it's you, then try again"));
        return out(ok({ username: l.username, password: l.password, totp: null, skips_2fa: false }));
      }
      case 'logins.fill_cross': {
        const l = login(p.id);
        if (!l) return out(err('not_found'));
        if (req.confirmed !== true) return out(err('cancelled'));
        return out(ok({ username: l.username, password: l.password, totp: null, cross: false }));
      }
      case 'logins.copy': {
        const l = login(p.id);
        if (!l) return out(err('not_found'));
        if (needsCheck()) return out(err('verification_required'));
        this.effects.push({ type: 'copy', text: p.field === 'username' ? l.username : l.password });
        return out(ok({ copied: true, field: p.field }));
      }
      case 'generate.copy': this.effects.push({ type: 'copy', text: p.password }); this._generated(p.password, p.url ? new URL(p.url).hostname : ''); return out(ok({ copied: true }));
      case 'generate.used': this._generated(p.password, p.url ? new URL(p.url).hostname : ''); return out(ok({ recorded: true }));
      case 'cards.list': return out(ok({ items: this.vault.cards.map(({ number, security_code, ...rest }) => rest), locked: false }));
      case 'cards.fill': {
        if (req.confirmed !== true) return out(err('cancelled'));
        const c = this.vault.cards.find((x) => x.id === p.id);
        if (p.purpose === 'copy' && p.field) { this.effects.push({ type: 'copy', text: c[p.field] }); return out(ok({ copied: true, field: p.field })); }
        return out(ok({ number: c.number, security_code: c.security_code, cardholder_name: 'A', expiry_month: 1, expiry_year: 2030 }));
      }
      case 'logins.search': return out(ok({ items: this.vault.logins.filter((l) => l.title.includes(p.query)).map(({ password, totp, ...rest }) => ({ ...rest, domain: host(rest.url) })), locked: false, truncated: false }));
      case 'generate': return out(ok({ password: 'Generated-Pw-123!' }));
      case 'totp.set': {
        const value = String(p.totp || '');
        if (!/^otpauth:\/\/totp\/.+secret=[A-Z2-7]{16,}/i.test(value) && !/^[A-Z2-7]{16,}$/i.test(value)) return out(err('invalid_params', '2FA secret is not valid'));
        if (!p.id) return out(ok({ code: '123456', remaining_secs: 20 }));
        const l = login(p.id);
        if (!l) return out(err('not_found'));
        if (host(l.url) !== host(p.url)) return out(err('url_mismatch'));
        l.totp = value;
        l.has_totp = true;
        this._changed();
        return out(ok({ id: l.id, title: l.title, username: l.username, has_totp: true, has_passkey: false }));
      }
      case 'notes.create': {
        const f = p.fields || {};
        if (!String(f.title || '').trim()) return out(err('invalid_params', 'a note needs a title'));
        this.vault.notes ??= [];
        const id = `note-${this.vault.notes.length + 1}`;
        this.vault.notes.push({ id, title: String(f.title).trim(), notes: String(f.notes || '') });
        this._changed();
        return out(ok({ id, title: String(f.title).trim(), kind: 'note' }));
      }
      case 'notes.list': {
        const words = String(p.query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const items = (this.vault.notes || []).filter((n) => words.every((w) => n.title.toLowerCase().includes(w)))
          .map(({ id, title }) => ({ id, title, favorite: false, updated: 0, vault_id: this.vault.id }));
        return out(ok({ items, truncated: false, locked: false, vaults: [] }));
      }
      case 'items.list': {
        const kinds = Array.isArray(p.kinds) && p.kinds.length ? p.kinds : TYPED.slice(3);
        const items = this._typed().filter((x) => kinds.includes(x.kind)).map((x) => ({ id: x.id, kind: x.kind, title: x.title,
          detail: x.data.ssid || x.data.bank_name || '', favorite: !!x.favorite, updated: 0, attachments: 0, vault_id: this.vault.id }));
        return out(ok({ items, truncated: false, locked: false, vaults: [] }));
      }
      case 'items.get': {
        const x = this._typed().find((i) => i.id === p.id);
        if (!x) return out(err('not_found', 'no such item'));
        if (needsCheck()) return out(err('verification_required', "Confirm it's you, then try again"));
        const fields = [];
        if (x.password) fields.push({ name: 'password', secret: true });
        const nested = { wifi: 'wifi', bank_account: 'bank' }[x.kind] || x.kind;
        for (const [k, v] of Object.entries(x.data)) fields.push({ name: `${nested}.${k}`, value: String(v), secret: false });
        return out(ok({ id: x.id, kind: x.kind, title: x.title, detail: '', urls: x.urls, notes: x.notes, fields, attachments: [],
          favorite: !!x.favorite, updated: 0, vault: null }));
      }
      case 'items.reveal': {
        const x = this._typed().find((i) => i.id === p.id);
        if (!x || p.field !== 'password' || !x.password) return out(err('not_found', 'this item has no such field'));
        if (needsCheck()) return out(err('verification_required', "Confirm it's you, then try again"));
        if (p.copy === true) { this.effects.push({ type: 'copy', text: x.password }); return out(ok({ copied: true })); }
        return out(ok({ name: 'password', value: x.password }));
      }
      case 'notes.get': {
        const n = (this.vault.notes || []).find((x) => x.id === p.id);
        if (!n) return out(err('not_found', 'no such note'));
        if (needsCheck()) return out(err('verification_required', "Confirm it's you, then try again"));
        if (p.copy === true) {
          if (!n.notes) return out(ok({ copied: false }));
          this.effects.push({ type: 'copy', text: n.notes });
          return out(ok({ copied: true }));
        }
        return out(ok({ id: n.id, title: n.title, notes: n.notes, favorite: false, updated: 0 }));
      }
      // The home vault only (the move offer counts its items).
      case 'vaults.list': {
        const items = this.vault.logins.length + this.vault.cards.length + (this.vault.notes?.length || 0);
        return out(ok({ vaults: [{ id: this.vault.id, name: '', home: true, kind: 'personal', role: null, can_edit: true,
          can_reveal: true, items, open: true, error: null, last_sync: null }], teams: null }));
      }
      // Pins: `known` comes back too, so a test sees what the background sent.
      case 'vaults.set_pins':
        this.vault.pins = p.ids;
        return out(ok({ pins: p.ids, max: 5, known: p.known ?? null }));
      default: return out(err('invalid_params', `unknown method ${m}`));
    }
  }
}
