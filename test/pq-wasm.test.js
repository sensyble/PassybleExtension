// Quantum-resistant keys on the real WebAssembly (src/wasm/, `npm run wasm`): the X-Wing parts the browser vault
// uses (v2 device approval keys, v2 public keys and keysNeedPublish, the shared vault upgrade calls). Skipped when
// src/wasm/ isn't built or comes from a core without them.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createAccountKeys, memoryKeyStore } from '../src/background/account-keys.js';
import { createKnownKeys } from '../src/background/teams/known-keys.js';
import { memoryStore } from '../src/background/teams/teams-store.js';
import { b64urlDecode } from '../src/shared/b64url.js';

const dir = new URL('../src/wasm/', import.meta.url);
const built = existsSync(new URL('pass_wasm_bg.wasm', dir)) && existsSync(new URL('pass_wasm_kdf.wasm', dir));
let glue = null;
let skip = built ? false : 'src/wasm/ is not built (npm run wasm)';
const PASSWORD = 'correct-horse-battery-staple-orbit';
const ACCOUNT = 'acc_demo';
const json = (text) => JSON.parse(text);

before(async () => {
  if (skip) return;
  glue = await import(new URL('pass_wasm.js', dir));
  await glue.default({ module_or_path: readFileSync(new URL('pass_wasm_bg.wasm', dir)) });
  const { loadKdf } = await import(new URL('kdf.js', dir));
  glue.setKdf(await loadKdf(readFileSync(new URL('pass_wasm_kdf.wasm', dir))));
  if (typeof glue.DeviceApprovalKeys?.newV2 !== 'function') skip = 'src/wasm/ is from a core without X-Wing: npm run wasm';
});

test('v2 device approval keys: an X-Wing key and its hash for the request, a v2 QR, kept across a restart', (t) => {
  if (skip) return t.skip(skip);
  const keys = glue.DeviceApprovalKeys.newV2();
  try {
    assert.equal(keys.isV2(), true);
    assert.equal(b64urlDecode(keys.kemPub()).length, 1216, 'X-Wing public key');
    assert.equal(b64urlDecode(keys.kh()).length, 32);
    assert.match(keys.approvalQr('akq1'), /^passyble:approve\/v2\?id=akq1&kh=/);
    const again = glue.DeviceApprovalKeys.restore(String(keys.secret()));
    assert.equal(again.kemPub(), keys.kemPub());
    assert.equal(again.kh(), keys.kh());
    again.free();
  } finally {
    keys.free();
  }
  const v1 = new glue.DeviceApprovalKeys();
  assert.equal(v1.kemPub(), undefined);
  v1.free();
  assert.equal(typeof glue.ApprovedKeys.prototype.quantumResistant, 'function');
});

test('the approval request from account-keys.js carries kem_pub and kh from the real keys', async (t) => {
  if (skip) return t.skip(skip);
  let body = null;
  const data = {};
  const keys = createAccountKeys({
    glue: async () => glue,
    account: { current: async () => null, accessToken: async () => null, base: async () => 'https://account.example.test' },
    local: {},
    store: memoryKeyStore(),
    session: { get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async (o) => Object.assign(data, o), remove: async (k) => { delete data[k]; } },
    fetch: async (url, init) => {
      body = JSON.parse(init.body);
      return { status: 201, ok: true, json: async () => ({ id: 'akq_1', poll_token: 'akp_1' }), headers: { get: () => null } };
    },
    consent: async () => true,
  });
  await keys.approvalStart({ email: 'demo@example.com' });
  assert.equal(b64urlDecode(body.kem_pub).length, 1216);
  assert.equal(b64urlDecode(body.kh).length, 32);
  assert.ok(body.enc_pub && body.commitment);
});

test('v2 public keys: ensureKeyset publishes kem_pub with sig2, and keysNeedPublish asks for them over classic ones', (t) => {
  if (skip) return t.skip(skip);
  const agent = new glue.BrowserAgent(JSON.stringify({ device_id: 'node-test' }));
  assert.ok(json(agent.create(PASSWORD)).result.vault_id);
  const made = json(agent.ensureKeyset(ACCOUNT)).result;
  const keys = made.public_keys;
  assert.equal(keys.account, ACCOUNT);
  assert.equal(b64urlDecode(keys.kem_pub).length, 1216);
  assert.ok(keys.sig2);
  assert.deepEqual(json(glue.publicKeysCheck(JSON.stringify(keys))).result, { valid: true, kem: true, fingerprint: made.fingerprint });
  const { kem_pub: _kem, sig2: _sig2, ...classic } = keys;
  assert.equal(json(glue.publicKeysCheck(JSON.stringify(classic))).result.kem, false);

  assert.deepEqual(json(agent.keysNeedPublish(ACCOUNT, undefined)).result, { needed: true }, 'none on the service');
  assert.deepEqual(json(agent.keysNeedPublish(ACCOUNT, JSON.stringify(classic))).result, { needed: true }, 'classic keys');
  assert.deepEqual(json(agent.keysNeedPublish(ACCOUNT, JSON.stringify(keys))).result, { needed: false });
  // The same keyset again: the X-Wing key stays.
  assert.equal(json(agent.ensureKeyset(ACCOUNT)).result.public_keys.kem_pub, keys.kem_pub);
  agent.free();
});

test('shared vaults: the upgrade calls browser-teams.js uses are there', (t) => {
  if (skip) return t.skip(skip);
  for (const name of ['pqStatus', 'pqMaintain', 'pqUpgradeNow', 'merge', 'save', 'info', 'setMembersAllowed', 'setUploadAllowed', 'uploadCopy',
    'uploaded', 'takeUnsentEdits', 'confirmOldCopy']) {
    assert.equal(typeof glue.SharedVault.prototype[name], 'function', name);
  }
  // Refusals browser-teams.js tells apart by the core's key, in the core's words.
  for (const [key, text] of [
    ['share.members_not_allowed', "the server says you don't manage this shared vault, so who has access stays as it is. Nobody was added or removed"],
    ['server.members_manager_only', "your changes to this shared vault are kept on this device. They go out once a manager's app has synced"],
  ]) {
    assert.equal(glue.coreMessageIs(text, key), true, key);
    assert.equal(glue.coreMessageIs(text, 'share.no_upload'), false, key);
  }
});

test('keys seen before (known-keys.js) with the real core: a part left out or damaged is put back, a forged one is not kept', async (t) => {
  if (skip) return t.skip(skip);
  const keysFor = () => {
    const agent = new glue.BrowserAgent(JSON.stringify({ device_id: 'node-test' }));
    agent.create(PASSWORD);
    const keys = json(agent.ensureKeyset(ACCOUNT)).result.public_keys;
    agent.free();
    return keys;
  };
  const classic = ({ kem_pub: _kem, sig2: _sig2, ...rest }) => rest;
  const store = memoryStore('id');
  const known = () => createKnownKeys({ store, check: async (keys) => json(glue.publicKeysCheck(JSON.stringify(keys))).result });
  const bob = keysFor();
  const other = keysFor();
  // The service puts its own X-Wing key into Bob's keys: it doesn't count and isn't remembered.
  const forged = { ...bob, kem_pub: other.kem_pub, sig2: other.sig2 };
  assert.deepEqual(await known().strongest(forged), forged);
  assert.deepEqual(await store.all(), []);

  assert.deepEqual(await known().strongest(bob), bob);
  for (const answer of [classic(bob), { ...bob, sig2: bob.sig }, forged]) assert.deepEqual(await known().strongest(answer), bob);
  // Other keys of the same account get nothing from these, and a damaged record is worth nothing.
  assert.deepEqual(await known().strongest(classic(other)), classic(other));
  const [rec] = await store.all();
  await store.put({ ...rec, keys: forged });
  assert.deepEqual(await known().strongest(classic(bob)), classic(bob));
});
