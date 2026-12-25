// Passyble background: MV3 service worker in Chromium, background module script in Firefox.
// URLs and origins sent to the agent always come from the browser's sender info (`sender.url`,
// `sender.origin`, `tabs.get`), never from what a content script claims. It holds no vault data: a
// credential being filled or copied, or a just-submitted password for the save banner, only passes
// through and is never logged. Secret copies are made by the desktop app when it can, which keeps them
// out of clipboard history.
import { ext, isGecko } from './shared/api.js';
import { appStuck, asksPerson, NativeClient } from './background/native-client.js';
import { ErrorCode, PassError, Reason, canTryAgain } from './shared/errors.js';
import { getSettings, onSettingsChanged } from './shared/settings.js';
import { shouldOfferPendingOtp, latePendingOtp, PENDING_OTP_WINDOW_MS } from './shared/otp-logic.js';
import { createClipboardClearer, defaultClearNow, writeClipboard } from './background/clipboard-clear.js';
import { DRAFT_ALARM, createDrafts } from './shared/drafts.js';
import { parsePairingLink, normalizeServerAddress } from './shared/pairing.js';
import { isNeverSave, addNeverSave, NEVER_SAVE_CARDS_KEY } from './shared/never-save.js';
import { createCardSave } from './background/card-save.js';
import { generatorOptions, prefersNoSymbols, rememberSymbols, rememberOptions } from './shared/generate-prefs.js';
import { generateNow } from './shared/generate-now.js';
import { createCommands } from './background/commands.js';
import { MENU_SAVE_SELECTION, createNoteClip } from './background/note-clip.js';
import { createOwnItems } from './background/local/own-items.js';
import { createKept } from './background/local/kept.js';
import { createHttpAuth } from './background/http-auth.js';
import { generatePassword, isPlainPassword, DEFAULT_LENGTH, PIN_DEFAULT_LENGTH, PIN_MIN_LENGTH, PIN_MAX_LENGTH, wordsOf } from './shared/generator.js';
import { mayAutoSave, createGeneratedPasswords, passwordHash } from './background/generated.js';
import { createHeldPasswords } from './background/held-passwords.js';
import { changedPlan, changesOf, filledLogin, liveFilled } from './background/fill-changes.js';
import { isSecureFormUrl } from './shared/cards.js';
import { t, tp } from './shared/i18n.js';
import { openWelcome } from './shared/welcome-link.js';
import { friendlyError, isHostMissing, moveResultText } from './shared/messages.js';
import { createHeldMove, HELD_MAX_SECS } from './background/held-move.js';
import { LocalBackend, TICK_ALARM } from './background/local/local-backend.js';
import { loadWasm } from './background/local/wasm.js';
import { BREACH_NOTIFICATION, breachNotice, createBreachWatch } from './background/local/breach-watch.js';
import { EDITOR_KINDS, TYPED_KINDS } from './shared/item-types.js';
import { defaultVaultStore } from './background/local/vault-store.js';
import { keySession } from './background/local/session.js';
import { createAccount, deviceName, DEV_BASE_KEY } from './background/account.js';
import { createAccountKeys, defaultKeyStore, MAX_ACCOUNT_PASSWORD } from './background/account-keys.js';
import { openSupport } from './shared/support-link.js';
import { isSafariExtension, safariPort } from './background/native-safari.js';
import { VERSIONS_ALARM, VERSIONS_PATH, VERSIONS_URL, applyUpdate, createVersionCheck } from './background/app-versions.js';
import { allowedWhileReadOnly, detectPlatform, ownVersion } from './shared/app-versions.js';
import { b64urlDecode, b64urlEncode } from './shared/b64url.js';
import { MASTER_MIN_LENGTH } from './shared/master-password.js';
import { chosenVault, newLoginVaultChoice, teamsErrorKey } from './shared/vaults.js';
import { ACROSS_VAULTS, createBrowserTeams, hasTeamsApi } from './background/teams/browser-teams.js';
import { createSync } from './background/sync.js';
import { syncOutcome } from './shared/sync.js';
import { createOrgApi } from './background/teams/org-api.js';
import { createCloudFiles } from './background/teams/cloud-files.js';
import { CLOUD_SYNC_ALARM, CLOUD_SYNC_PERIOD_MIN } from './background/teams/cloud-cadence.js';
import { createSendClient } from './background/teams/send-client.js';
import { defaultKnownKeysStore } from './background/teams/known-keys.js';
import { defaultKeptStore, defaultTeamsStore } from './background/teams/teams-store.js';
import {
  APP_GONE_KEY, DEFAULT_VAULT_SETTINGS, DELETE_BACKUP_MS, HOST_MISSES_KEY, HOST_SEEN_KEY, LOCAL_REMINDER_KEY, VAULT_MODE_KEY,
  MOVE_KEY, MoveState, browserModeOffered, hostOutcome, moveAfterImport, moveOfferDue, nextHostState, sanitizeMove,
  VaultMode, autoLockSecs, backupFileName, browserVaultSupported, dismissLocalReminder, getVaultMode, getVaultSettings,
  isDriveRecord, isLocalOnlyVault, localReminderDue, sanitizeVaultSettings, setVaultMode,
  MASTER_TIP_KEY, clearMasterTip, dismissMasterTip, masterTipAfterUnlock, masterTipVisible, sanitizeMasterTips,
} from './shared/vault-mode.js';

// How long a typed login waits for its outcome and its banner: a sign-in with a 2FA step, and a sign-up or password
// change with a code by e-mail before the last step. A banner on screen then has another minute.
const SAVE_TTL_MS = 5 * 60_000;
const SIGNUP_TTL_MS = 10 * 60_000;
const SAVE_GRACE_MS = 60_000;
const offerLife = (save) => (save.kind === 'login' ? SAVE_TTL_MS : SIGNUP_TTL_MS);
const saveLife = (save) => offerLife(save) + SAVE_GRACE_MS;
const expired = (save) => Date.now() - save.at > saveLife(save);
const SAVE_EDIT_PATH = 'src/save/edit.html';
// The username of an earlier step: on the same site, and on another one (a company's own sign-in page follows at once).
const IDENTIFIER_TTL_MS = 10 * 60_000;
const IDENTIFIER_ELSEWHERE_MS = 2 * 60_000;
// A login the user said no to isn't offered again by the next step of the same sign-up.
const ANSWERED_MS = 10 * 60_000;
const FOCUS_TTL_MS = 10 * 60_000;
const BACKOFF_MS = 10_000;
const DRAFT_TTL_MS = 30 * 60_000;
// Undo window for an auto-saved submit: as long as the agent keeps the copy `logins.restore` puts back.
const AUTO_UNDO_MS = 60_000;
const CROSS_FILL_TTL_MS = 2 * 60_000;
const SIMILAR_TTL_MS = 5 * 60_000;
const CROSS_OFFER_TTL_MS = 10 * 60_000;
const POPUP_SEARCH_TTL_MS = 60_000;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;

// Safari routes native messages one at a time to its containing app (background/native-safari.js).
const safari = isSafariExtension();
const client = new NativeClient({
  connect: (name) => (safari ? safariPort((host, msg) => ext.runtime.sendNativeMessage(host, msg), name) : ext.runtime.connectNative(name)),
  lastError: () => ext.runtime.lastError,
});

async function versionsUrl() {
  try {
    const self = await ext.management?.getSelf?.();
    if (self?.installType === 'development') {
      const dev = (await ext.storage.local.get(DEV_BASE_KEY))?.[DEV_BASE_KEY];
      if (typeof dev === 'string' && /^https?:\/\/[^/?#]+$/.test(dev)) return `${dev}${VERSIONS_PATH}`;
    }
  } catch { /* the default */ }
  return VERSIONS_URL;
}

// The Safari extension ships inside the macOS and iOS apps and follows their versions: not checked here.
let platformKey = null;
const versionCheck = createVersionCheck({
  ext,
  version: () => ownVersion(ext),
  platform: () => (platformKey ??= safari ? Promise.resolve(null) : detectPlatform({ api: ext })),
  url: versionsUrl,
});

function extensionUpdateError() {
  return new PassError(ErrorCode.UPDATE_REQUIRED, 'Update the Passyble extension to keep filling', Reason.EXTENSION_UPDATE);
}

// An update downloaded while this version is read-only is applied at once. Chromium only: Firefox
// postpones an update until restart for an add-on that listens to this event.
let updateReady = false;
const updateReadyWaiters = new Set();
if (!isGecko && !safari) {
  ext.runtime.onUpdateAvailable?.addListener(() => {
    updateReady = true;
    for (const done of [...updateReadyWaiters]) done();
    versionCheck.blocked().then((blocked) => { if (blocked) ext.runtime.reload?.(); }).catch(() => {});
  });
}

function waitUpdateReady(ms) {
  if (updateReady) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { updateReadyWaiters.delete(done); clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, ms);
    updateReadyWaiters.add(done);
  });
}

let unavailableUntil = 0;
let unavailableWhy = null; // the reason of that failure: 'app_frozen', or null for "not running"

function noteUnavailable(err) {
  // Only its windows hang: it still answers.
  if (err.code !== ErrorCode.AGENT_UNAVAILABLE || err.reason === Reason.APP_STUCK) return;
  unavailableUntil = Date.now() + BACKOFF_MS;
  unavailableWhy = err.reason === Reason.APP_FROZEN ? err.reason : null;
}

function stillUnavailable() {
  return new PassError(ErrorCode.AGENT_UNAVAILABLE, 'Passyble desktop app is not running', unavailableWhy ?? undefined);
}

// Read-only methods lost with a native port that just closed are sent once more on a fresh port;
// anything else could have reached the agent already.
const RETRY_ON_NEW_PORT = new Set([
  'status', 'logins.find', 'logins.search', 'logins.save_check', 'cards.list', 'cards.save_check', 'identities.list',
  'generate', 'unlock.options', 'icons.get', 'password.check', 'passkey.find', 'passkey.create_options',
  'vaults.list', 'vaults.pins', 'vaults.own', 'sites.rule_hint', 'sites.suggest', 'sites.name_for',
]);

function retryOnNewPort(method, err) {
  return RETRY_ON_NEW_PORT.has(method) && err?.portClosed === true && !isHostMissing(err);
}

let uiStuck = false; // the last `status`: the app's windows hang, so it can't ask the person anything

/** The app turned a request down that asks the person something: because its windows hang? */
async function stuckInstead(method, err) {
  if (!asksPerson(method)) return false;
  const refused = err.code === ErrorCode.CANCELLED || err.code === ErrorCode.TIMEOUT
    || (err.code === ErrorCode.NOT_SUPPORTED && method === 'unlock.hello');
  if (!refused) return false;
  return askUiStuck();
}

async function askUiStuck() {
  try {
    uiStuck = (await client.request('status')).ui_stuck === true;
  } catch {
    uiStuck = false;
  }
  return uiStuck;
}

/**
 * Calls the agent (desktop app, or the browser vault in browser mode). `automatic` calls back off for a
 * few seconds after the app was unavailable, so browsing does not spawn a native host per navigation.
 */
async function agent(method, params = {}, { automatic = false, confirmed = false } = {}) {
  if (!allowedWhileReadOnly(method, params) && await versionCheck.blocked()) throw extensionUpdateError();
  if (await inBrowserMode()) return localAgent(method, params, { automatic, confirmed });
  if (automatic && Date.now() < unavailableUntil) {
    throw stillUnavailable();
  }
  try {
    let result;
    try {
      result = await client.request(method, params);
    } catch (err) {
      if (!retryOnNewPort(method, err)) throw err;
      result = await client.request(method, params);
    }
    unavailableUntil = 0;
    noteAgentOutcome(null);
    if (method === 'status') uiStuck = result?.ui_stuck === true;
    return result;
  } catch (err) {
    if (await stuckInstead(method, PassError.from(err))) throw appStuck();
    const e = PassError.from(err);
    noteUnavailable(e);
    noteAgentOutcome(err);
    throw e;
  }
}

const vaultStore = defaultVaultStore();
const local = new LocalBackend({
  wasm: () => loadWasm((p) => ext.runtime.getURL(p)),
  store: vaultStore,
  session: keySession(ext.storage?.session),
  config: vaultConfig,
  alarms: ext.alarms,
});
// The vault in this browser, unlocked while the app is already used, for the click that moves its items.
const heldMove = createHeldMove({ local, area: ext.storage?.session });

let modeCache = null;

// Automatic breach checks of the vault in this browser (the setting is off by default; the app checks its own).
const breachWatch = createBreachWatch({
  local,
  alarms: ext.alarms,
  enabled: async () => (await getSettings()).breachWatch === true,
  browserMode: () => inBrowserMode(),
  notify: showBreachNotice,
});

/** One notification for the logins just found (grouped when several); false without the notifications permission. */
async function showBreachNotice(alerts) {
  const api = ext.notifications;
  if (typeof api?.create !== 'function') return false;
  try {
    if (typeof ext.permissions?.contains === 'function' && !(await ext.permissions.contains({ permissions: ['notifications'] }))) return false;
  } catch {
    return false;
  }
  const { title, message } = breachNotice(alerts, { t, tp });
  await api.create(BREACH_NOTIFICATION, { type: 'basic', iconUrl: ext.runtime.getURL('icons/icon-128.png'), title, message, priority: 1 });
  return true;
}

let breachSetting = null;
try {
  onSettingsChanged((s) => {
    const on = s?.breachWatch === true;
    if (on === breachSetting) return;
    breachSetting = on;
    breachWatch.onSetting(on).catch(() => {});
  });
} catch { /* no storage events here */ }

async function inBrowserMode() {
  modeCache ??= getVaultMode();
  return (await modeCache) === VaultMode.BROWSER;
}

const DEVICE_ID_KEY = `browserDeviceId`; // backticks: not a message name (test/i18n.test.js)

async function deviceId() {
  const got = await ext.storage.local.get(DEVICE_ID_KEY);
  const id = got?.[DEVICE_ID_KEY];
  if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) return id;
  const fresh = crypto.randomUUID();
  await ext.storage.local.set({ [DEVICE_ID_KEY]: fresh });
  return fresh;
}

async function vaultConfig() {
  const s = await getVaultSettings();
  const lockSecs = autoLockSecs(s.vaultAutoLockMins);
  return { device_id: await deviceId(), auto_lock_secs: (await heldMove.on()) ? Math.min(lockSecs, HELD_MAX_SECS) : lockSecs,
    verify_each_fill: s.vaultVerifyEachFill };
}

async function applyVaultSettings() {
  if (!(await inBrowserMode())) return;
  const s = await getVaultSettings();
  await local.setOptions({ auto_lock_secs: autoLockSecs(s.vaultAutoLockMins), verify_each_fill: s.vaultVerifyEachFill });
}

/**
 * agent() in browser mode. On `verification_required` ("Confirm each fill") it asks for the master
 * password in an extension page and retries once with that grant.
 */
async function localAgent(method, params, { automatic = false, confirmed = false } = {}) {
  lookForApp({ every: automatic ? APP_LOOK_AUTOMATIC_MS : APP_LOOK_MS }).catch(() => {});
  if (method === 'unlock') return unlockInBrowser();
  const call = async (grant) => {
    const copies = copySeq;
    const teams = browserTeams();
    const res = teams && ACROSS_VAULTS.has(method) && (await teams.ensureOpen().catch(() => false))
      ? await teams.handle(method, params, (p) => local.request(method, p, { grant, confirmed }), { grant, confirmed })
      : await local.request(method, params, { grant, confirmed });
    // A copy the agent released must be written before the answer.
    if (copySeq !== copies && !(await copyDone)) throw new PassError(ErrorCode.INTERNAL, 'copy failed', Reason.COPY_FAILED);
    return res;
  };
  try {
    return await call(null);
  } catch (err) {
    const e = PassError.from(err);
    if (e.code !== ErrorCode.VERIFICATION_REQUIRED || automatic) throw e;
    const grant = takeUnlockGrant(params?.id) ?? (await askUser('verify', { url: params?.url })).grant;
    return call(grant);
  }
}

// An unlock the user started to fill one login counts as that fill's check.
const UNLOCK_GRANT_TTL_MS = 100_000;
let unlockGrant = null;

function takeUnlockGrant(id) {
  const g = unlockGrant;
  if (!g || typeof id !== 'string' || g.id !== id || Date.now() - g.at > UNLOCK_GRANT_TTL_MS) return null;
  unlockGrant = null;
  return g.grant;
}

async function unlockInBrowser() {
  const info = await local.info();
  if (!info.hasVault) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser yet');
  if (!info.locked) return { locked: false };
  await askUser('unlock');
  return { locked: false };
}

// Browser mode asks in the popup what the desktop app asks in its own windows. One ask at a time; a new
// one cancels the old, and closing the popup that showed it cancels it.
const POPUP_PORT = 'passyble-popup';
const ASK_TTL_MS = 3 * 60_000;
const popupPorts = new Set();
let pendingAsk = null;

function cancelledError() {
  return new PassError(ErrorCode.CANCELLED, 'Cancelled');
}

function askUser(kind, info = {}) {
  pendingAsk?.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const token = crypto.randomUUID();
    let timer = null;
    const settle = (fn) => (value) => {
      if (pendingAsk?.token !== token) return;
      clearTimeout(timer);
      pendingAsk = null;
      fn(value);
    };
    pendingAsk = { token, kind, info, shown: false, resolve: settle(resolve), reject: settle(reject) };
    const ask = pendingAsk;
    timer = setTimeout(() => ask.reject(cancelledError()), ASK_TTL_MS);
    timer?.unref?.(); // Node (tests) only
    showAsk(ask).catch(() => ask.reject(cancelledError()));
  });
}

async function showAsk(ask) {
  if (popupPorts.size) {
    await ext.runtime.sendMessage({ type: 'vault.ask' }).catch(() => {});
    return;
  }
  const [tab] = await ext.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (pendingAsk !== ask) return;
  await openUnlockForm(tab, { query: 'ask=1' });
}

/** What the popup shows for the pending ask (no secret: a site, a title, a card's last digits). */
function publicAsk() {
  if (!pendingAsk) return null;
  const { token, kind, info } = pendingAsk;
  const out = { token, kind };
  for (const key of ['host', 'title', 'domain', 'card', 'lookalike']) if (typeof info?.[key] === 'string' && info[key]) out[key] = info[key].slice(0, 256);
  if (!out.host && isWebUrl(info?.url)) out.host = hostOf(info.url);
  return out;
}

function lookalikeDomain(value) {
  const domain = typeof value === 'string' ? value : value?.domain;
  return typeof domain === 'string' ? domain.trim().slice(0, 256) : '';
}

function label(value) {
  return typeof value === 'string' ? value.slice(0, 256) : '';
}

ext.runtime.onConnect?.addListener((port) => {
  if (port?.name !== POPUP_PORT || port.sender?.id !== ext.runtime.id || !isExtensionPage(port.sender || {})) return;
  popupPorts.add(port);
  const feedback = takePopupFeedback();
  if (feedback) { try { port.postMessage?.({ type: 'feedback', text: feedback }); } catch { /* closed again */ } }
  port.onDisconnect.addListener(() => {
    popupPorts.delete(port);
    if (!popupPorts.size && pendingAsk?.shown) pendingAsk.reject(cancelledError());
  });
});

let copyDone = Promise.resolve(true);
let copySeq = 0;

local.on('lock_state', (data) => {
  // Lock the shared vaults now: the service worker may live on, held by the native port.
  if (data?.locked === true) { try { teamsInstance?.lock(); } catch { /* not started */ } setCloudAlarm(false).catch(() => {}); }
  if (heldMove.active) return; // the pages show the app's lock state
  if (data?.locked === false) cloudPull('unlock');
  onLockState(data);
  if (data?.locked === false && pendingAsk?.kind === 'unlock') pendingAsk.resolve({});
  breachWatch.onLockState(data?.locked === true).catch(() => {});
});
local.on('vault_changed', () => { featuresCache = null; vaultChanged(); });
local.on('copy', ({ text }) => {
  copySeq++;
  copyDone = writeClipboard(ext, text).then(async (ok) => {
    if (ok) await clipboardClearer.schedule(text).catch(() => {});
    return ok;
  }, () => false);
});

async function lockOnComputerLock() {
  if (!(await getVaultSettings()).vaultLockOnIdle) return;
  if (await inBrowserMode()) await local.lock(false);
  else await heldMove.release();
}

ext.idle?.onStateChanged?.addListener((state) => {
  if (state === 'locked') lockOnComputerLock().catch(() => {});
});

// The browser keeps running after its last window closed (background apps): lock as if it had exited.
ext.windows?.onRemoved?.addListener(async () => {
  try {
    const browser = await inBrowserMode();
    const left = await ext.windows.getAll({ windowTypes: ['normal'] });
    if (left.length) return;
    if (browser) await local.lock(false);
    else await heldMove.release();
  } catch { /* the browser is going away */ }
});

let appliedMode; // the mode onModeChanged last applied (the storage event follows the handler's own call)
const firstMode = Promise.resolve().then(() => inBrowserMode()).catch(() => false);

async function onModeChanged() {
  modeCache = null;
  const browser = await inBrowserMode();
  if (appliedMode === browser) return;
  // The first decision for the app changes nothing: it was asked before that too.
  const changed = browser !== (appliedMode ?? await firstMode);
  appliedMode = browser;
  featuresCache = null;
  unavailableUntil = 0;
  if (changed) await forgetUnsaved();
  pendingAsk?.reject(cancelledError());
  if (browser) {
    await heldMove.end();
    broadcastToActiveTabs({ type: 'lock_state', locked: (await local.info()).locked });
  } else {
    if (await heldMove.on()) stopBrowserVaultWork();
    else await local.reset().catch(() => {});
    if (changed) catchUp(); // from here on the app says what changes
  }
  if (changed) ext.runtime.sendMessage({ type: 'vault_mode' }).catch(() => {});
  refreshActiveBadges();
}

/** The app is used now: nothing of the vault in this browser goes on by itself while it waits to be moved. */
function stopBrowserVaultWork() {
  try { teamsInstance?.lock(); } catch { /* not started */ }
  setCloudAlarm(false).catch(() => {});
  breachWatch.onLockState(true).catch(() => {});
}

ext.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes) return;
  if (VAULT_MODE_KEY in changes) onModeChanged().catch(() => {});
  else if (Object.keys(DEFAULT_VAULT_SETTINGS).some((k) => k in changes)) applyVaultSettings().catch(() => {});
});

// The Passyble app always wins over the browser vault.

const DETECT_TIMEOUT_MS = 20_000;
let detecting = Promise.resolve();

async function hostState() {
  const got = await ext.storage.local.get([VAULT_MODE_KEY, HOST_SEEN_KEY, HOST_MISSES_KEY, APP_GONE_KEY]).catch(() => ({}));
  const misses = got?.[HOST_MISSES_KEY] && typeof got[HOST_MISSES_KEY] === 'object' ? got[HOST_MISSES_KEY] : {};
  return { mode: got?.[VAULT_MODE_KEY] ?? null, host: got?.[HOST_SEEN_KEY] ?? null, misses: misses.count, missAt: misses.at,
    appGone: got?.[APP_GONE_KEY] === true };
}

let hostClean = false;
let hostQueue = Promise.resolve();

function noteHost(outcome) {
  const run = hostQueue.then(() => applyHostOutcome(outcome));
  hostQueue = run.catch(() => {});
  return run;
}

async function applyHostOutcome(outcome) {
  if (!browserVaultSupported()) return null;
  const prev = await hostState();
  const next = nextHostState(prev, outcome);
  const patch = {};
  if (next.host && next.host !== prev.host) patch[HOST_SEEN_KEY] = next.host;
  if (next.misses !== (Number(prev.misses) || 0) || next.missAt !== (Number(prev.missAt) || 0)) {
    patch[HOST_MISSES_KEY] = { count: next.misses, at: next.missAt };
  }
  if (next.appGone !== prev.appGone) patch[APP_GONE_KEY] = next.appGone;
  // Before the mode switch, while the browser vault is still open to count its items.
  if (next.switched) {
    await offerMove().catch(() => {});
    if (await moveOffered().catch(() => false)) await heldMove.hold(await vaultConfig()).catch(() => {});
  }
  if (next.mode && next.mode !== prev.mode) patch[VAULT_MODE_KEY] = next.mode;
  if (Object.keys(patch).length) await ext.storage.local.set(patch);
  if (patch[VAULT_MODE_KEY]) await onModeChanged();
  hostClean = next.host === 'present' && !next.misses && !next.appGone && next.mode === VaultMode.APP;
  return next;
}

/** A host not found counts towards "the app is gone"; the app not running or slow never does. */
function noteAgentOutcome(err) {
  if (!browserVaultSupported()) return;
  if (err && !isHostMissing(err) && PassError.from(err).code !== ErrorCode.AGENT_UNAVAILABLE) return;
  const outcome = hostOutcome(err, isHostMissing);
  if (outcome !== 'missing' && hostClean) return;
  noteHost(outcome).catch(() => {});
}

async function probeHost({ timeoutMs = DETECT_TIMEOUT_MS } = {}) {
  let failure = null;
  try {
    await client.request('status', {}, { timeoutMs });
  } catch (err) {
    failure = err;
  } finally {
    // Browser mode does not keep the native port open.
    if (await inBrowserMode()) client.disconnect();
  }
  return hostOutcome(failure, isHostMissing);
}

/** New install: app mode silently when the native host is there; otherwise the setup guide asks. */
async function detectMode() {
  if (!browserVaultSupported() || (await getVaultMode())) return;
  const outcome = await probeHost();
  if (await getVaultMode()) return; // the user chose meanwhile
  await noteHost(outcome);
}

// Browser mode looks for the app whenever Passyble or the browser is used, never on a timer. While it isn't installed
// that is one refused `connectNative`: no program starts and nothing is stored.
const APP_LOOK_MS = 3000;
const APP_LOOK_AUTOMATIC_MS = 30_000; // a page load
let probing = null;
let lookedAt = 0;

/** Browser mode or nothing chosen: looks whether the Passyble app is installed now, at most once per `every`. */
function lookForApp({ every = APP_LOOK_MS } = {}) {
  if (!browserVaultSupported()) return Promise.resolve(null);
  const since = Date.now() - lookedAt;
  if (!probing && since >= 0 && since < every) return Promise.resolve(null);
  probing ??= (async () => {
    try {
      if ((await getVaultMode()) === VaultMode.APP) return null;
      lookedAt = Date.now();
      return await noteHost(await probeHost());
    } finally {
      probing = null;
    }
  })();
  return probing;
}

// Back from the download page or the installer: the browser's window gets the focus again.
ext.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === (ext.windows.WINDOW_ID_NONE ?? -1)) return;
  inBrowserMode().then((on) => (on ? lookForApp() : null)).catch(() => {});
});

async function moveRecord(vaultId) {
  const got = await ext.storage.local.get(MOVE_KEY).catch(() => ({}));
  return sanitizeMove(got?.[MOVE_KEY], vaultId);
}

/** Browser mode found the app: the one-time offer to move this browser's items (none for an empty vault). */
async function offerMove() {
  const info = await local.info();
  if (!info.hasVault || !info.vaultId || (await moveRecord(info.vaultId))) return;
  let count = null;
  if (!info.locked) {
    const list = await local.request('vaults.list').catch(() => null);
    const vaults = Array.isArray(list?.vaults) ? list.vaults : [];
    const home = vaults.find((v) => v?.home) || vaults[0];
    if (Number.isInteger(home?.items)) count = home.items;
  }
  if (count === 0) return;
  await ext.storage.local.set({ [MOVE_KEY]: { state: MoveState.OFFER, vault_id: info.vaultId, count, at: Date.now() } });
}

/** Whether the offer to move this browser's items is waiting for an answer. */
async function moveOffered() {
  const rec = await storedBrowserVault();
  return !!rec?.id && (await moveRecord(rec.id))?.state === MoveState.OFFER;
}

async function storedBrowserVault() {
  return vaultStore.load().catch(() => null);
}

async function moveState(rec) {
  if (!rec?.id) return null;
  return (await moveRecord(rec.id)) || sanitizeMove({ state: MoveState.LATER, vault_id: rec.id, count: null });
}

/**
 * Moves the browser vault's items into the Passyble app (`items.import`). The password is never kept, and isn't needed
 * (`verification_required` says it is) while the vault is still unlocked from before the app was found.
 */
async function moveToApp(msg) {
  requireBrowserVault();
  if (await inBrowserMode()) throw new PassError(ErrorCode.INVALID_STATE, 'Use the Passyble app first');
  const rec = await storedBrowserVault();
  if (!rec?.id) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser');
  const status = await agent('status');
  if (!Array.isArray(status?.features) || !status.features.includes('items.import')) {
    throw new PassError(ErrorCode.NOT_SUPPORTED, 'This Passyble app cannot take items from the browser', Reason.NEEDS_UPDATE);
  }
  let opened;
  if (!msg.password) {
    if (!(await heldMove.unlocked())) throw new PassError(ErrorCode.VERIFICATION_REQUIRED, 'The vault in this browser is locked');
    opened = await local.exportForMove(null);
  } else if (await linkedBrowserVault()) {
    const link = await accountKeys.vaultLink();
    const p = accountPasswordParams(msg);
    const ak = await accountKeys.openAccountKey({ accountId: link.account, akId: link.ak_id, password: p.password,
      secretKey: p.secretKey, shared: p.shared, email: p.email });
    try {
      opened = await local.exportForMove((fresh) => fresh.unlockWithAccountKey(ak));
    } finally {
      ak.free?.();
    }
  } else {
    const password = masterPassword(msg.password);
    opened = await local.exportForMove((fresh) => fresh.unlock(password));
  }
  const params = { file: b64urlEncode(opened.file), key: b64urlEncode(opened.key) };
  opened.key.fill(0);
  if (typeof msg.vault === 'string' && msg.vault) params.vault = msg.vault.slice(0, 128);
  let res;
  try {
    res = await agent('items.import', params);
  } catch (err) {
    if (PassError.from(err).code !== ErrorCode.LOCKED) throw err;
    await agent('unlock');
    res = await agent('items.import', params);
  }
  const record = moveAfterImport(opened.vaultId || rec.id, res);
  await ext.storage.local.set({ [MOVE_KEY]: record });
  await heldMove.release().catch(() => {});
  return record;
}

async function reminderDismissals() {
  const got = await ext.storage.local.get(LOCAL_REMINDER_KEY).catch(() => ({}));
  const value = got?.[LOCAL_REMINDER_KEY];
  return value && typeof value === 'object' ? value : {};
}

async function vaultFlags(info) {
  const localOnly = isLocalOnlyVault(info);
  return {
    local_only: localOnly,
    drive_needs_app: isDriveRecord(info),
    reminder: localOnly && localReminderDue(await reminderDismissals(), info.vaultId),
  };
}

async function browserPopupExtras() {
  const info = await local.info();
  // Alongside the rest, so the popup opens no later than without it.
  const breachedSoon = info.hasVault && !info.locked ? breachWatch.found() : Promise.resolve([]);
  lookForApp().catch(() => {});
  const accountUnlock = info.hasVault ? await accountKeys.unlockInfo().catch(() => null) : null;
  const canSync = info.hasVault ? await browserCanSync() : false;
  const breached = await breachedSoon;
  return { browser: true, ...(await vaultFlags(info)), ask: publicAsk(), account_unlock: accountUnlock, can_sync: canSync,
    can_typed_edit: true, breached };
}

async function vaultState() {
  await detecting.catch(() => {});
  const mode = await getVaultMode();
  const got = await ext.storage.local.get([HOST_SEEN_KEY, APP_GONE_KEY]).catch(() => ({}));
  const host = got?.[HOST_SEEN_KEY] || null;
  const supported = browserVaultSupported();
  const out = { mode, supported, host, app_installed: supported && !browserModeOffered({ supported, host }),
    app_gone: got?.[APP_GONE_KEY] === true, move: null,
    has_vault: false, locked: true, source: null, backed_up_at: 0, broken: null, aside: [], settings: await getVaultSettings() };
  let info;
  if (mode === VaultMode.BROWSER) {
    info = await local.info();
    Object.assign(out, { has_vault: info.hasVault, locked: info.locked, backed_up_at: info.backedUpAt, created_at: info.createdAt,
      source: info.hasVault ? info.source : null, name: info.name || '', broken: info.broken, aside: info.aside });
  } else {
    const rec = await vaultStore.load().catch(() => null);
    info = { hasVault: !!rec, vaultId: rec?.id || null, source: rec?.source || null };
    Object.assign(out, { has_vault: !!rec, backed_up_at: rec?.backedUpAt || 0, created_at: rec?.createdAt || 0, source: rec?.source || null });
    if (supported && rec) out.move = await moveState(rec);
  }
  out.master_tip = mode === VaultMode.BROWSER && !!info.hasVault && masterTipVisible(await masterTips(), info.vaultId);
  return Object.assign(out, await vaultFlags(info));
}

async function masterTips() {
  const got = await ext.storage.local.get(MASTER_TIP_KEY).catch(() => ({}));
  return sanitizeMasterTips(got?.[MASTER_TIP_KEY]);
}

async function updateMasterTips(vaultId, update) {
  if (!vaultId) return;
  await ext.storage.local.set({ [MASTER_TIP_KEY]: update(await masterTips(), vaultId) });
}

/**
 * After an unlock with a typed master password, sets the per-vault weak flag from the core's rule.
 * Only the flag is kept, never the password, score or reasons.
 */
async function recordMasterTip(password) {
  try {
    const info = await local.info();
    if (!info.hasVault || !info.vaultId) return;
    const check = await masterPasswordRule(password, info.name ? [info.name] : []);
    await updateMasterTips(info.vaultId, (tips, id) => masterTipAfterUnlock(tips, id, !check.ok));
  } catch { /* the flags stay as they were */ }
}

async function useBrowserVault() {
  await setVaultMode(VaultMode.BROWSER);
  await ext.storage.local.set({ [APP_GONE_KEY]: false }).catch(() => {});
  await onModeChanged();
}

async function requireBrowserModeOffered() {
  if (!browserModeOffered({ supported: browserVaultSupported(), host: (await hostState()).host })) {
    throw new PassError(ErrorCode.INVALID_STATE, 'The Passyble app is installed on this computer, so Passyble uses it here');
  }
}

const APP_CHECK_TIMEOUT_MS = 20_000;

async function checkForApp() {
  client.disconnect();
  unavailableUntil = 0;
  const app = await probeHost({ timeoutMs: APP_CHECK_TIMEOUT_MS });
  await noteHost(app).catch(() => {});
  return { app, mode: await getVaultMode() };
}

function vaultFileOf(value) {
  let file;
  try {
    file = b64urlDecode(String(value || ''));
  } catch {
    throw new PassError(ErrorCode.INVALID_PARAMS, 'This is not a Passyble vault file');
  }
  if (!file.length || file.length > MAX_VAULT_FILE) throw new PassError(ErrorCode.INVALID_PARAMS, 'This is not a Passyble vault file');
  return file;
}

function requireBrowserVault() {
  if (!browserVaultSupported()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'This browser can not keep the vault (no WebAssembly, IndexedDB or storage.session)');
}

function masterPassword(value, { create = false } = {}) {
  const password = typeof value === 'string' ? value : '';
  if (!password || password.length > MAX_MASTER_PASSWORD || (create && [...password].length < MASTER_MIN_LENGTH)) {
    throw new PassError(ErrorCode.INVALID_PARAMS, 'Bad master password');
  }
  return password;
}

function masterNames(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((n) => typeof n === 'string' && n.trim() && n.length <= 320).map((n) => n.trim()).slice(0, 8);
}

/** The core's master password rule; the signed-in account's e-mail counts as known. Never logged or kept. */
async function masterPasswordRule(password, names) {
  const known = masterNames(names);
  const email = (await account.status().catch(() => null))?.email;
  if (typeof email === 'string' && email && !known.includes(email)) known.push(email);
  return local.checkMasterPassword(password, known);
}

// A vault file up to this size (a vault of 1000 logins is 1 to 2 MB).
const MAX_VAULT_FILE = 64 * 1024 * 1024;

/** Runs `fn`; on `locked`, brings up the desktop app's unlock prompt once and retries (unless `prompt` is false). */
async function withUnlock(fn, { prompt = true, forItem = null } = {}) {
  try {
    return await fn();
  } catch (err) {
    if (PassError.from(err).code !== ErrorCode.LOCKED) throw err;
    if (!(typeof prompt === 'function' ? await prompt() : prompt)) throw err;
    await agent('unlock', forParams(forItem));
    return fn();
  }
}

async function unlocksInPage() {
  try {
    const status = await agent('status');
    return Array.isArray(status.features) && status.features.includes('unlock.inline');
  } catch {
    return false;
  }
}

// An unlock started to fill one login tells the desktop app (`for`), so with "Confirm each fill" that
// unlock is that fill's check: one prompt, not two.
const UNLOCK_FOR_TTL_MS = 2 * 60_000;
const unlockFor = new Map(); // tabId -> { id, at }

function forParams(id) {
  return typeof id === 'string' && id && id.length <= 128 ? { for: id } : {};
}

function unlockForTab(tabId) {
  const pending = typeof tabId === 'number' ? unlockFor.get(tabId) : null;
  return pending && Date.now() - pending.at < UNLOCK_FOR_TTL_MS ? pending.id : null;
}

function unlockForPage(msg, sender) {
  if (forParams(msg?.for).for) return msg.for;
  if (typeof sender?.tab?.id === 'number') return unlockForTab(sender.tab.id);
  const form = unlockFormTab;
  return form && Date.now() - form.at < UNLOCK_FOR_TTL_MS ? unlockForTab(form.tabId) : null;
}

function promptFor(msg) {
  return { prompt: msg?.inline !== true };
}

const MAX_MASTER_PASSWORD = 1024;
const UNLOCK_ASK_TTL_MS = 60_000;
let unlockAsk = null;
let popupSearch = null;
let unlockFormTab = null;

async function unlockOptions() {
  // Both at once: Windows Hello starts one round trip sooner. An older app's error on `unlock.options` is
  // moot once `status` answers.
  const asked = agent('unlock.options');
  asked.catch(() => {});
  const status = await agent('status');
  const features = Array.isArray(status.features) ? status.features : [];
  const browser = features.includes('vault.browser') ? { browser: true } : {};
  if (!features.includes('unlock.inline')) return { inline: false, locked: !!status.locked, hello: false, hello_auto: false, hello_pending: false };
  if (!status.locked) return { inline: true, locked: false, hello: false, hello_auto: false, hello_pending: false, ...browser };
  // Its windows hang: the master password only, without waiting for what Windows Hello can do.
  if (status.ui_stuck === true) return { inline: true, locked: true, hello: false, hello_auto: false, hello_pending: false, stuck: true };
  const opts = await asked;
  const hello = opts?.hello === true;
  return { inline: true, locked: opts?.locked !== false, hello, hello_auto: hello && helloAutoAllowed(), hello_pending: !!helloPending, ...browser };
}

// One Windows Hello unlock at a time for the whole extension; callers join the one in progress. After the
// user declines it, it does not start on its own for HELLO_QUIET_MS and the master password form shows first.
const HELLO_QUIET_MS = 30_000;
let helloPending = null;
let helloDeclinedAt = 0;

function helloAutoAllowed() {
  return Date.now() - helloDeclinedAt >= HELLO_QUIET_MS;
}

function helloDeclined() {
  helloDeclinedAt = Date.now();
}

async function helloCall(forItem) {
  // The last `status` said its windows hang: asked once more, so nobody waits for a Windows Hello that never comes.
  if (uiStuck && !(await inBrowserMode()) && await askUiStuck()) throw appStuck();
  return unlockCall('unlock.hello', forParams(forItem));
}

function helloUnlock(forItem = null) {
  if (!helloPending) {
    const asked = helloCall(forItem).then((res) => {
      unlockedHere();
      return res;
    }, (err) => {
      const code = PassError.from(err).code;
      if (code === ErrorCode.CANCELLED || code === ErrorCode.NOT_SUPPORTED) helloDeclined();
      // Nobody answered the prompt: it is called off, so the next click gets a new one.
      if (code === ErrorCode.TIMEOUT || PassError.from(err).reason === Reason.APP_STUCK) unlockCall('unlock.cancel').catch(() => {});
      throw err;
    }).finally(() => { if (helloPending === asked) helloPending = null; });
    helloPending = asked;
  }
  return helloPending;
}

/** "Use master password instead": calls off the pending `unlock.hello`; older apps lack `unlock.cancel`. */
async function helloCancel() {
  helloDeclined();
  // Not joined any more: were the app stuck in that request, the next click would wait with it and show nothing.
  helloPending = null;
  try {
    return await unlockCall('unlock.cancel');
  } catch (err) {
    if (PassError.from(err).code === ErrorCode.NOT_SUPPORTED) return { cancelled: false };
    throw err;
  }
}

async function unlockCall(method, params = {}) {
  try {
    return await agent(method, params);
  } catch (err) {
    const e = PassError.from(err);
    if (e.code === ErrorCode.INVALID_PARAMS && /unknown method/i.test(e.message)) {
      throw new PassError(ErrorCode.NOT_SUPPORTED, 'unknown method', Reason.NEEDS_UPDATE);
    }
    throw e;
  }
}

/** The pages hear the unlock at once, without waiting for the agent's `lock_state` event. */
function unlockedHere() {
  unlockFor.clear();
  broadcastToActiveTabs({ type: 'lock_state', locked: false });
  refreshActiveBadges();
  recheckSaves();
}

/**
 * The master password is never typed into the page: the popup opens with its unlock form
 * (`action.openPopup`, Chrome 127+), or where that isn't allowed (Firefox outside a toolbar click) a small window.
 */
async function openUnlockForm(tab, { query = 'unlock=1' } = {}) {
  unlockAsk = { tabId: tab?.id, at: Date.now() };
  unlockFormTab = { tabId: tab?.id, at: Date.now() };
  if (typeof ext.action?.openPopup === 'function') {
    try {
      await ext.action.openPopup(typeof tab?.windowId === 'number' ? { windowId: tab.windowId } : undefined);
      return { opened: 'popup' };
    } catch { /* not allowed here: a window instead */ }
  }
  unlockAsk = null;
  const size = { width: 360, height: 420 };
  let place = {};
  try {
    const w = await ext.windows.get(tab.windowId);
    place = { left: Math.round(w.left + Math.max(0, (w.width - size.width) / 2)), top: Math.round(w.top + Math.max(0, Math.min(120, (w.height - size.height) / 2))) };
  } catch { /* the browser places it */ }
  await ext.windows.create({ url: ext.runtime.getURL(`src/popup/popup.html?${query}`), type: 'popup', focused: true, ...size, ...place });
  return { opened: 'window' };
}

let toldLocked = null; // the lock state the pages heard last

function onLockState(data) {
  const locked = !!data?.locked;
  toldLocked = locked;
  broadcastToActiveTabs({ type: 'lock_state', locked });
  ext.runtime.sendMessage({ type: 'lock_state', locked }).catch(() => {});
  refreshActiveBadges();
  if (locked) {
    for (const s of tabs.values()) s.filled = null;
  } else {
    unlockFor.clear();
    recheckSaves();
  }
}

client.on('lock_state', (data) => {
  unavailableUntil = 0; // it is running
  featuresCache = null;
  if (data?.locked) heldMove.release().catch(() => {});
  onLockState(data);
});

/**
 * The app was away (`away`: it restarted, or its connection was lost) or is used from now on: whatever it said meanwhile was
 * missed. Locked after it was away, it locks the vault held for the move too, as its own message would have.
 */
async function catchUp({ away = false } = {}) {
  featuresCache = null;
  unavailableUntil = 0;
  if (await inBrowserMode()) return;
  try {
    const locked = !!(await agent('status', {}, { automatic: true }))?.locked;
    if (locked && away) await heldMove.release().catch(() => {});
    if (locked !== toldLocked) onLockState({ locked });
  } catch { /* gone again: the pages find out when they ask */ }
  vaultChanged();
}
client.on('reconnected', () => { catchUp({ away: true }); });

// The first change is told at once; what follows within this time (the sync after a save) is one more notice at its end.
const VAULT_CHANGED_MS = 150;
let vaultChangedTimer = 0;
let vaultChangedMore = false;

/**
 * The vault changed: an edit in the popup, the desktop app or another browser, or a merged sync. The agent says
 * so (`vault_changed`, from the desktop app or the browser vault) and the popup's own edits call this too, so an
 * open inline menu, an open popup and the toolbar badge ask again at once. Nothing is polled.
 */
function vaultChanged() {
  if (vaultChangedTimer) { vaultChangedMore = true; return; }
  vaultChangedTimer = setTimeout(() => {
    vaultChangedTimer = 0;
    if (!vaultChangedMore) return;
    vaultChangedMore = false;
    vaultChanged();
  }, VAULT_CHANGED_MS);
  broadcastToActiveTabs({ type: 'vault_changed' });
  ext.runtime.sendMessage({ type: 'vault_changed' }).catch(() => {});
  refreshActiveBadges();
}

client.on('vault_changed', () => vaultChanged());

const clipboardClearer = createClipboardClearer({ ext, clearNow: defaultClearNow(ext) });

// The popup keeps and reads its unsaved forms itself; here they are only deleted.
const drafts = createDrafts({ ext });

// Registered at top level so the alarm wakes a suspended service worker / event page.
ext.alarms?.onAlarm.addListener((alarm) => {
  clipboardClearer.onAlarm(alarm).catch((err) => console.warn('[Passyble] clipboard clear failed', err));
  if (alarm?.name === TICK_ALARM) {
    inBrowserMode().then((on) => (on ? local.tick() : heldMove.unlocked())).catch((err) => console.warn('[Passyble] vault timer failed', err));
  }
  if (alarm?.name === DRAFT_ALARM) drafts.dropExpired().catch(() => {});
  versionCheck.onAlarm(alarm);
  breachWatch.onAlarm(alarm)?.catch(() => {});
  if (alarm?.name === VERSIONS_ALARM) account.syncWithApp().catch(() => {});
  if (alarm?.name === CLOUD_SYNC_ALARM) cloudPull('alarm');
});

// The service worker hears the network come back: the shared vaults are checked at once.
globalThis.addEventListener?.('online', () => cloudPull('online'));

async function clipboardCopied(msg) {
  return { scheduled: await clipboardClearer.schedule(msg.value) };
}

// Windows Hello and the app's prompt take the focus, which closes the popup: the outcome of a copy it
// asked for goes to the tab's page or the next popup instead. Never a secret, only the notice text.
const POPUP_FEEDBACK_TTL_MS = 2 * 60_000;
let popupFeedback = null;

function takePopupFeedback() {
  const pending = popupFeedback;
  popupFeedback = null;
  return pending && Date.now() - pending.at < POPUP_FEEDBACK_TTL_MS ? pending.text : null;
}

/** Whether the sending popup still has its port open. Chrome names the document; elsewhere any open popup counts. */
function popupStillOpen(sender) {
  const doc = sender?.documentId;
  const ports = [...popupPorts];
  if (doc && ports.some((p) => p.sender?.documentId)) return ports.some((p) => p.sender?.documentId === doc);
  return ports.length > 0;
}

async function tellAfterPopup(sender, tabId, text) {
  if (!text || popupStillOpen(sender)) return;
  const id = Number(tabId);
  if (Number.isInteger(id) && id >= 0) {
    const res = await Promise.resolve().then(() => sendToFrame(id, { type: 'cmd.notice', text }, 0)).catch(() => null);
    if (res?.ok) return;
  }
  popupFeedback = { text, at: Date.now() };
}

/**
 * Something the user asked for from the keyboard or the page's menu didn't work: said on the page, else in the
 * popup, which opens for it where the browser lets it (or says it when the user opens it next).
 */
async function tellFailure(tab, err) {
  const e = PassError.from(err);
  if (e.code !== ErrorCode.CANCELLED) await tellResult(tab, friendlyError(e));
}

/** The same way for any text. */
async function tellResult(tab, text) {
  if (typeof tab?.id !== 'number') return;
  const res = isWebUrl(tab.url) ? await Promise.resolve().then(() => sendToFrame(tab.id, { type: 'cmd.notice', text }, 0)).catch(() => null) : null;
  if (res?.ok) return;
  popupFeedback = { text, at: Date.now() };
  try { await ext.action?.openPopup?.(typeof tab.windowId === 'number' ? { windowId: tab.windowId } : undefined); } catch { /* the next popup says it */ }
}

/** One value of an identity, for the page's identity or (off a secure page) from the item itself. */
async function identityValue(msg) {
  const url = await formCopyPage(msg.tabId);
  let res;
  if (url) {
    res = await callNew(() => withUnlock(() => agent('identities.fill', { url, id: itemId(msg.id) }), promptFor(msg)));
  } else {
    const item = await callNew(() => withUnlock(() => agent('items.get', { id: itemId(msg.id) }), promptFor(msg)));
    res = Object.fromEntries((Array.isArray(item?.fields) ? item.fields : []).map((f) => [String(f?.name).replace(/^identity\./, ''), f?.value]));
    res.full_name = item?.detail;
  }
  if (msg.field !== 'address') return String(res?.[msg.field] || '');
  const place = [res?.postal_code, res?.city].filter(Boolean).join(' ');
  return [res?.address1, res?.address2, res?.address3, place, res?.region, res?.country].filter(Boolean).join(', ');
}

async function copyWithFeedback(msg, sender, run, { done, notDone }) {
  let res;
  try {
    res = await run();
  } catch (err) {
    const e = PassError.from(err);
    const text = e.code === ErrorCode.CANCELLED ? notDone : friendlyError(e);
    tellAfterPopup(sender, msg.tabId, text).catch(() => {});
    throw err;
  }
  tellAfterPopup(sender, msg.tabId, done(res)).catch(() => {});
  return res;
}

/** The message for a copy that didn't happen. */
function copyNotDone(msg) {
  const own = ['popup.copy-item', 'popup.card-copy'].includes(msg.type) ? COPY_NOTICE[msg.field] : null;
  return own?.notDone ?? 'popupCopyFailed';
}

const COPY_NOTICE = {
  username: { done: 'popupCopiedUsername', notDone: 'popupNotCopiedUsername' },
  password: { done: 'popupCopiedByAppPassword', notDone: 'popupNotCopiedPassword' },
  totp: { done: 'popupCopiedByAppOtp', notDone: 'popupNotCopiedOtp' },
  number: { done: 'popupCopiedCardNumberClears', notDone: 'popupNotCopiedCardNumber' },
  security_code: { done: 'popupCopiedSecurityCodeClears', notDone: 'popupNotCopiedSecurityCode' },
};

/** The popup's copies that an unlock may interrupt; a note or an item's field only when it is copied, not shown. */
function copyAfterUnlock(copy) {
  if (!copy || typeof copy !== 'object') return false;
  if (['popup.copy-item', 'popup.card-copy', 'popup.identity-copy'].includes(copy.type)) return true;
  return ['popup.item-reveal', 'popup.note-get'].includes(copy.type) && copy.copy === true;
}

/** The popup copies a value it gets by itself. When it closed meanwhile the copy is made here, and the page told. */
async function copyForClosedPopup(msg, sender, value, { secret, done }) {
  if (!value || popupStillOpen(sender)) return;
  const ok = await writeClipboard(ext, value).catch(() => false);
  if (ok && secret) await clipboardClearer.schedule(value).catch(() => {});
  await tellAfterPopup(sender, msg.tabId, ok ? done : t('popupCopyFailed'));
}

/** Finishes the fill or copy (`then.fill`, `then.copy`) a popup asked for before an unlock that may have closed it. */
async function finishAfterUnlock(msg, sender, res) {
  const fill = msg.then?.fill;
  if (fill) {
    const done = await sendToFillFrame(Number(fill.tabId), { type: 'cmd.fill-item', id: itemId(fill.id) })
      .catch((err) => ({ ok: false, error: PassError.from(err).toJSON() }));
    const filled = !!done && done.ok !== false;
    if (!filled) fillNotDone(msg, sender, done?.error || null);
    return { ...res, filled };
  }
  const copy = msg.then?.copy;
  if (copyAfterUnlock(copy)) {
    try {
      return { ...res, copy: { result: (await pageHandlers[copy.type]({ ...copy, inline: true }, sender)) ?? null } };
    } catch (err) {
      return { ...res, copy: { error: PassError.from(err).toJSON() } };
    }
  }
  return res;
}

/** The popup may be gone by now: the page says why the fill it asked for did not happen. */
function fillNotDone(msg, sender, error) {
  if (error?.code === ErrorCode.CANCELLED) return;
  tellAfterPopup(sender, msg.then.fill.tabId, error ? friendlyError(error) : t('commonNoLoginForm')).catch(() => {});
}

function unlockNotDone(msg, sender, err) {
  if (msg.then?.fill) fillNotDone(msg, sender, PassError.from(err));
  const copy = msg.then?.copy;
  if (copyAfterUnlock(copy)) tellAfterPopup(sender, copy.tabId, t(copyNotDone(copy))).catch(() => {});
}

/** @type {Map<number, {fill?: any, save?: any, identifier?: any, focus?: any, navAt?: number, otpFieldAt?: number, draft?: any, crossFill?: any}>} */
const tabs = new Map();

function tabState(tabId) {
  let s = tabs.get(tabId);
  if (!s) { s = {}; tabs.set(tabId, s); }
  return s;
}

ext.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  held.tabClosed(tabId);
  forgetPrivateNames(tabId);
  drafts.drop(tabId).catch(() => {});
  kept.tabClosed(tabId).catch(() => {});
});

// Generated passwords that couldn't be saved yet (background/held-passwords.js), and hashes of those copied to paste.
const held = createHeldPasswords();
const COPIED = 'copied';
const copied = createGeneratedPasswords();
// Usernames of a sign-up's first step, for its password step in another tab (the link in the e-mail).
const signupNames = new Map();
const MAX_SIGNUP_NAMES = 20;
const PRIVATE = 'private';
// Private windows and Firefox's containers are other visitors to the site.
const nameKey = (sender, origin) => `${sender.tab?.incognito ? PRIVATE : ''} ${sender.tab?.cookieStoreId || ''} ${origin}`;

function rememberSignupName(key, username) {
  signupNames.delete(key);
  signupNames.set(key, { username, at: Date.now() });
  if (signupNames.size > MAX_SIGNUP_NAMES) signupNames.delete(signupNames.keys().next().value);
  const purge = setTimeout(() => {
    for (const [k, v] of signupNames) if (Date.now() - v.at >= IDENTIFIER_TTL_MS) signupNames.delete(k);
  }, IDENTIFIER_TTL_MS + 50);
  purge?.unref?.(); // Node (tests) only
}

/** The last private tab was closed: what was typed in private windows is gone with it. */
function forgetPrivateNames(closedTabId) {
  if (![...signupNames.keys()].some((k) => k.startsWith(PRIVATE))) return;
  Promise.resolve().then(() => ext.tabs.query({})).catch(() => []).then((open) => {
    if ((open || []).some((tab) => tab.incognito && tab.id !== closedTabId)) return;
    for (const k of signupNames.keys()) if (k.startsWith(PRIVATE)) signupNames.delete(k);
  });
}

// A save under way through it writes nothing any more. `timesCleared`: also without what waits for its own vault.
let timesForgotten = 0;
let timesCleared = 0;

/**
 * Another account, vault or mode: nothing typed, generated or half filled in before may land there. Unsaved forms of the
 * popup go too (shared/drafts.js); those of the vault in this browser stay sealed in it.
 * `switched`: only another vault of the same user, so a generated password whose vault
 * is known waits for it.
 */
async function forgetUnsaved({ switched = false } = {}) {
  timesForgotten++;
  if (!switched) timesCleared++;
  held.clear({ known: switched });
  signupNames.clear();
  copied.clear();
  for (const s of tabs.values()) {
    for (const key of ['save', 'others', 'draft', 'identifier', 'generated', 'autoSaved', 'answered']) s[key] = null;
    if (s.crossOffer) forgetCrossSecrets(s.crossOffer);
    s.crossOffer = null;
  }
  await kept.forgetTabs().catch(() => {});
  await drafts.dropAll().catch(() => {});
}

// One login per frame waits for its outcome: `save` is the one asked about (now or next), `others` those of other
// frames, so that a frame can't push out what was typed into the page above it.
const MAX_FRAME_SAVES = 5;

const holds = (s, save) => !!save && (s?.save === save || s?.others?.get(save.frameId) === save);

function setAside(s, save) {
  s.others ??= new Map();
  s.others.delete(save.frameId);
  s.others.set(save.frameId, save);
  // Never the page's own for a frame's.
  if (s.others.size > MAX_FRAME_SAVES) s.others.delete([...s.others.keys()].find((id) => id !== 0));
}

function letGo(s, save) {
  if (s.save === save) s.save = null;
  else if (s.others?.get(save.frameId) === save) s.others.delete(save.frameId);
}

function saveOfFrame(s, frameId) {
  return s.save && (s.save.frameId ?? 0) === frameId ? s.save : s.others?.get(frameId) || null;
}

function putSave(s, save) {
  const now = s.save && !expired(s.save) ? s.save : null;
  if (now && now.frameId !== save.frameId) {
    if (save.frameId !== 0) { setAside(s, save); return; }
    if (!now.shown) setAside(s, now);
  }
  s.others?.delete(save.frameId);
  s.save = save;
}

/** Makes a frame's login the one asked about, unless one is on screen. */
function bringForward(s, want) {
  if (s.save && !expired(s.save) && (s.save.shown || want(s.save))) return;
  const next = [...(s.others?.values() || [])].reverse().find((x) => !expired(x) && want(x));
  if (!next) return;
  s.others.delete(next.frameId);
  if (s.save && !expired(s.save)) setAside(s, s.save);
  s.save = next;
}

/** The banner was answered: a frame's login that was used meanwhile is asked about next. */
function askNext(s, tabId) {
  if (s.save || !s.others?.size) return;
  bringForward(s, (x) => x.ready);
  if (s.save) tellUsed(tabId);
}

// Chromium stops an idle service worker after 30 s and with it what is in memory only. While a login waits to be
// saved, a cheap call every 20 s keeps it running, no longer than that login lives.
const AWAKE_MS = 20_000;
let awakeTimer = 0;
function stayAwake() {
  if (awakeTimer) return;
  awakeTimer = setInterval(() => {
    const waits = held.size > 0 || [...tabs.values()].some((s) => [s.save, ...(s.others?.values() || [])].some((x) => x && !expired(x))
      || (s.draft && !s.draft.named && Date.now() - s.draft.at < IDENTIFIER_TTL_MS));
    if (!waits) { clearInterval(awakeTimer); awakeTimer = 0; return; }
    try { Promise.resolve(ext.runtime.getPlatformInfo?.()).catch(() => {}); } catch { /* not there */ }
  }, AWAKE_MS);
  awakeTimer?.unref?.(); // Node (tests) only
}

function purgeLater(s, save) {
  const left = saveLife(save) - (Date.now() - save.at);
  const purge = setTimeout(() => {
    if (!holds(s, save)) return;
    if (expired(save)) letGo(s, save);
    else purgeLater(s, save);
  }, Math.max(0, left) + 50);
  purge?.unref?.(); // Node (tests) only; browsers return a number
}

const EXTENSION_ORIGIN = ext.runtime.getURL('');

function isExtensionPage(sender) {
  return typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
}

function senderUrl(sender) {
  // A sub-frame's own URL only: the tab URL belongs to the top frame (another origin, maybe).
  return sender.url || ((sender.frameId ?? 0) === 0 ? sender.tab?.url : '') || '';
}

function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return 'null'; }
}

/**
 * The sender frame's origin as the browser reports it; "null" for an opaque (sandboxed) origin, which must
 * not be treated as the site its URL names. Firefox has no `sender.origin`, and its content scripts skip
 * opaque-origin documents.
 */
function senderOrigin(sender) {
  if (typeof sender.origin === 'string' && sender.origin) return sender.origin;
  return safeOrigin(senderUrl(sender));
}

/** The sender frame's URL, or '' (refused) when the browser says its origin differs (opaque / sandboxed). */
function frameUrl(sender) {
  const url = senderUrl(sender);
  if (typeof sender.origin === 'string' && sender.origin && sender.origin !== safeOrigin(url)) return '';
  return url;
}

function isWebUrl(url) {
  return /^https?:\/\//i.test(url || '');
}

function requireWebUrl(url) {
  if (!isWebUrl(url)) throw new PassError(ErrorCode.NOT_FOUND, 'Passyble only works on http(s) pages', Reason.WEB_PAGES_ONLY);
  return url;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// `status.features`, cached briefly: content scripts ask before showing a card or address menu.
const FEATURES_TTL_MS = 30_000;
let featuresCache = null;

async function agentFeatures({ automatic = false } = {}) {
  if (featuresCache && Date.now() - featuresCache.at < FEATURES_TTL_MS) return featuresCache.features;
  const status = await agent('status', {}, { automatic });
  const features = Array.isArray(status?.features) ? status.features : [];
  featuresCache = { at: Date.now(), features };
  return features;
}

/** Files are read from the Passyble app only: an app without the `attachments` feature (or this browser's vault) gets a clear refusal. */
async function requireAttachments() {
  if (await inBrowserMode() || !(await agentFeatures()).includes('attachments')) {
    throw new PassError(ErrorCode.NOT_SUPPORTED, 'Attachments need the Passyble app', Reason.NEEDS_UPDATE);
  }
}

async function formFeatures({ automatic = false } = {}) {
  if (!(await getSettings()).formFill) return { cards: false, identities: false };
  const features = await agentFeatures({ automatic });
  return { cards: features.includes('cards'), identities: features.includes('identities') };
}

/**
 * Whether the popup lists cards and addresses, on any page: `cards.list` answers for a page they may be filled into, else
 * the item list does (`items.typed`). Not a matter of "Offer cards and addresses", which is about pages.
 */
function listsForms(features, url, feature) {
  return features.includes(feature) && (isSecureFormUrl(url) || features.includes('items.typed'));
}

/** The tab's page for a copy from a card or address, or '' where it is copied like any other item (no page named). */
async function formCopyPage(tabId) {
  const url = await tabUrl(tabId);
  if (!isSecureFormUrl(url) && (await agentFeatures()).includes('items.typed')) return '';
  return requireSecureFormUrl(url);
}

/** The vault's cards and addresses without a page (`items.list`): titles and public lines, as `cards.list` rows. */
async function formsWithoutPage() {
  const res = await callNew(() => agent('items.list', { kinds: ['card', 'identity'], limit: TYPED_LIMIT }));
  const items = Array.isArray(res?.items) ? res.items : [];
  const common = (i) => ({ id: i.id, title: i.title, favorite: i.favorite, vault_id: i.vault_id });
  return {
    cards: items.filter((i) => i.kind === 'card').map((i) => ({ ...common(i), last4: /(\d{4})$/.exec(i.detail || '')?.[1] || '' })),
    identities: items.filter((i) => i.kind === 'identity').map((i) => ({ ...common(i), full_name: i.detail || '' })),
    locked: !!res?.locked,
  };
}

/** The page a card or address goes to: https (or http on this device) only, as the agent checks too. */
function requireSecureFormUrl(url) {
  if (!isSecureFormUrl(url)) {
    throw new PassError(ErrorCode.NEEDS_SECURE_PAGE, t('bgFormsNeedHttps'));
  }
  return url;
}

async function formUrl(sender) {
  if (!(await getSettings()).formFill) {
    throw new PassError(ErrorCode.NOT_SUPPORTED, 'Cards and addresses are turned off in the Passyble settings', Reason.FORMS_OFF);
  }
  return requireSecureFormUrl(frameUrl(sender));
}

/**
 * The desktop app's local check of a password about to be saved (`password.check`): only codes come back,
 * `null` when it can't answer. Not cached, not logged, never asks to unlock.
 */
async function passwordCheck({ password, username = '', url = '', id = null, title = '' }) {
  if (typeof password !== 'string' || !password || password.length > FIELD_LIMITS.password) return null;
  try {
    const params = { password };
    if (typeof username === 'string' && username) params.username = username.slice(0, FIELD_LIMITS.username);
    if (isWebUrl(url)) params.url = url;
    if (typeof id === 'string' && id && id.length <= 128) params.id = id;
    if (typeof title === 'string' && title) params.title = title.slice(0, FIELD_LIMITS.title);
    return publicCheck(await agent('password.check', params, { automatic: true }));
  } catch {
    return null;
  }
}

/** Only the fields the pages use, with their types checked. */
function publicCheck(res) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.issues)) return null;
  const issues = res.issues
    .filter((i) => i && typeof i.code === 'string' && /^[a-z_]{1,32}$/.test(i.code))
    .slice(0, 16)
    .map((i) => {
      const out = { code: i.code, severity: ['high', 'medium', 'low'].includes(i.severity) ? i.severity : 'medium' };
      if (Number.isInteger(i.count) && i.count > 0) out.count = i.count;
      if (Number.isInteger(i.min_length) && i.min_length > 0) out.min_length = i.min_length;
      return out;
    });
  const score = Number.isInteger(res.score) ? Math.min(Math.max(res.score, 0), 4) : 0;
  return { score, label: typeof res.label === 'string' ? res.label : '', issues, vault_checked: res.vault_checked === true };
}

function reportOtpOutcome(url, outcome) {
  if (!isWebUrl(url)) return Promise.resolve();
  return agent('otp.outcome', { url, outcome }, { automatic: true }).catch(() => {});
}

function recordFill(tabId, itemId, patch = {}) {
  const s = tabState(tabId);
  if (!s.fill || s.fill.itemId !== itemId || Date.now() - s.fill.at > PENDING_OTP_WINDOW_MS) {
    s.fill = { itemId, at: Date.now(), otpFilledInline: false, consumed: false };
  }
  Object.assign(s.fill, patch);
}

/** Keeps what a fill put into this frame (the password only as a hash), so a submit with other values can offer an update. */
async function rememberFilled(sender, itemId, result, cross) {
  const url = frameUrl(sender);
  const origin = safeOrigin(url);
  if (!isWebUrl(url) || origin === 'null' || !result || typeof result !== 'object') return;
  const s = tabState(sender.tab.id);
  s.filled = await filledLogin({ itemId, origin, frameId: sender.frameId ?? 0, result, cross });
}

/** A PIN from the agent; the browser's own wasm makes it when the desktop app is not running. */
// A passphrase of 20 long words.
const MAX_GENERATED = 256;

/** `generate` parameters only the feature `generate.shapes` knows (agentParams in generate-plan.js), or null for a plain request. */
function generateShape(msg) {
  const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  const symbols = msg.symbols === false ? { symbols: false } : {};
  if (msg.mode === 'passphrase') {
    const out = { mode: 'passphrase', ...symbols };
    if (whole(msg.words, 1, 64)) out.words = msg.words;
    for (const key of ['min_chars', 'max_chars']) if (whole(msg[key], 1, 4096)) out[key] = msg[key];
    return out;
  }
  const out = { ...symbols };
  for (const key of ['uppercase', 'lowercase', 'digits']) if (msg[key] === false) out[key] = false;
  if (typeof msg.symbol_set === 'string' && /^[!-/:-@[-`{-~]{1,40}$/.test(msg.symbol_set)) out.symbol_set = msg.symbol_set;
  if (Object.keys(out).length === Object.keys(symbols).length) return null;
  if (whole(msg.length, 8, 128)) out.length = msg.length;
  return out;
}

/** The site for "Recently generated", from the browser's own tab, never the page's word. Not of a private window. */
function siteOfUse(tab) {
  return tab && !tab.incognito && isWebUrl(tab.url) ? { url: tab.url } : {};
}

/**
 * A generated password was used (filled, or copied by the browser), so it shows in "Recently generated" of the app or of the
 * vault here; `generate.copy` records its own. Best effort: only what the agent made a moment ago counts, and an older app has no such list.
 */
async function noteGenerated(password, tab) {
  if (typeof password !== 'string' || !password || password.length > MAX_GENERATED) return;
  await agent('generate.used', { password, ...siteOfUse(tab) }, { automatic: true }).catch(() => {});
}

/** The tab a popup message names, or null. */
async function namedTab(tabId) {
  try { return Number.isInteger(tabId) ? await ext.tabs.get(tabId) : null; } catch { return null; }
}

async function generatePin(msg) {
  const length = Number.isInteger(msg.length) && msg.length >= PIN_MIN_LENGTH && msg.length <= PIN_MAX_LENGTH ? msg.length : PIN_DEFAULT_LENGTH;
  const avoidWeak = msg.avoid_weak !== false;
  try {
    return await agent('generate', { mode: 'pin', length, avoid_weak: avoidWeak }, { automatic: !!msg.automatic });
  } catch (err) {
    if (PassError.from(err).code !== ErrorCode.AGENT_UNAVAILABLE) throw err;
    const { glue } = await loadWasm((p) => ext.runtime.getURL(p));
    if (typeof glue.generatePin !== 'function') throw err;
    return { password: String(glue.generatePin(length, avoidWeak)), local: true };
  }
}

const contentHandlers = {
  /** A save banner is on screen: the message itself keeps this service worker, and what the banner would save, alive. */
  async 'banner.open'() {
    return {};
  },

  async 'logins.find'(msg, sender) {
    return agent('logins.find', { url: requireWebUrl(frameUrl(sender)) }, { automatic: !!msg.automatic });
  },

  async 'logins.fill'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const result = await withUnlock(() => agent('logins.fill', { url, id: String(msg.id) }), { forItem: String(msg.id) });
    // A fill-only login's password goes into the page only; the save banner's Edit never shows it.
    recordFill(sender.tab.id, String(msg.id), { skipped: false, noReveal: result?.vault?.can_reveal === false });
    await rememberFilled(sender, String(msg.id), result, false);
    return result;
  },

  async 'fill.done'(msg, sender) {
    if (msg.otp) {
      recordFill(sender.tab.id, String(msg.id), { otpFilledInline: true });
      reportOtpOutcome(frameUrl(sender), 'used');
    }
    return {};
  },

  async 'totp.get'(msg, sender) {
    const params = { url: requireWebUrl(frameUrl(sender)) };
    // A picked login unlocks first; the pending code (no id) and `automatic` requests never ask.
    if (msg.id) params.id = String(msg.id);
    if (msg.id && msg.automatic !== true) return withUnlock(() => agent('totp.get', params), { forItem: params.id });
    return agent('totp.get', params);
  },

  async 'totp.popup'(msg, sender) {
    return withUnlock(() => agent('totp.popup', { url: requireWebUrl(frameUrl(sender)), id: String(msg.id) }), { forItem: String(msg.id) });
  },

  /**
   * The OTP toast's Copy: the desktop app copies the code itself, out of clipboard history. On
   * `not_supported` the toast copies the code it shows.
   */
  async 'totp.copy'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const id = itemId(msg.id);
    return callNew(() => withUnlock(() => agent('logins.copy', { id, field: 'totp', url }), { forItem: id }));
  },

  async 'otp.context'(msg, sender) {
    const url = frameUrl(sender);
    const s = tabState(sender.tab.id);
    if (sender.frameId === 0 && msg.navigation) {
      s.navAt = Date.now();
      s.otpFieldAt = 0;
    }
    const settings = await getSettings();
    const base = { pending: null, offer: false, autoFillOtp: settings.autoFillOtp,
      otpFieldElsewhere: !!s.otpFieldAt && s.otpFieldAt >= (s.navAt || 0) };
    if (!isWebUrl(url)) return base;
    let found;
    try {
      found = await agent('logins.find', { url }, { automatic: true });
    } catch {
      return base;
    }
    const pending = found.pending_otp || null;
    const record = s.fill || null;
    const now = Date.now();
    const items = found.items || [];
    // `quiet`: the site usually skips 2FA or skipped it now, so only a code field gets the code, never the toast.
    if (pending) {
      return { ...base, pending, items, late: false,
        offer: shouldOfferPendingOtp({ pending, record, now }),
        quiet: !!pending.skips_2fa || (record?.itemId === pending.id && !!record.skipped) };
    }
    // After the agent's window, the code of the login filled here is still offered, to a code field only.
    const late = latePendingOtp({ record, items, now });
    if (late) return { ...base, pending: late, items, offer: true, late: true, quiet: true };
    return { ...base, pending: null, items, offer: false };
  },

  async 'otp.field-seen'(msg, sender) {
    tabState(sender.tab.id).otpFieldAt = Date.now();
    return {};
  },

  async 'otp.consumed'(msg, sender) {
    recordFill(sender.tab.id, String(msg.id), { consumed: true });
    reportOtpOutcome(frameUrl(sender), 'used');
    return {};
  },

  async 'otp.outcome'(msg, sender) {
    if (msg.outcome !== 'asked' && msg.outcome !== 'skipped') throw badParams('Bad outcome');
    const s = tabState(sender.tab.id);
    if (msg.outcome === 'skipped' && (sender.frameId ?? 0) === 0 && s.fill) s.fill.skipped = true;
    await reportOtpOutcome(frameUrl(sender), msg.outcome);
    return {};
  },

  async unlock(msg, sender) {
    return agent('unlock', forParams(unlockForTab(sender.tab.id)));
  },

  async 'unlock.options'(msg, sender) {
    const id = forParams(msg.for).for;
    if (id) unlockFor.set(sender.tab.id, { id, at: Date.now() });
    else unlockFor.delete(sender.tab.id);
    return unlockOptions();
  },

  async 'unlock.hello'(msg, sender) {
    return helloUnlock(unlockForTab(sender.tab.id));
  },

  async 'unlock.cancel'() {
    return helloCancel();
  },

  async 'unlock.open-form'(msg, sender) {
    return openUnlockForm(sender.tab);
  },

  /**
   * `automatic`: the inline menu opened on its own. An agent from before `symbols` ignores `symbols: false`:
   * its answer is replaced by one generated here (`local: true`, so the browser's clipboard copies it).
   */
  async generate(msg) {
    if (msg.mode === 'pin') return generatePin(msg);
    const shape = generateShape(msg);
    if (shape) {
      if (!(await agentFeatures({ automatic: !!msg.automatic })).includes('generate.shapes')) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Made in the browser');
      return agent('generate', shape, { automatic: !!msg.automatic });
    }
    const params = {};
    if (Number.isInteger(msg.length) && msg.length >= 8 && msg.length <= 128) params.length = msg.length;
    if (msg.symbols === false) params.symbols = false;
    const res = await agent('generate', params, { automatic: !!msg.automatic });
    if (params.symbols === false && !isPlainPassword(res?.password)) {
      return { password: generatePassword({ length: params.length ?? DEFAULT_LENGTH, symbols: false }), local: true };
    }
    return res;
  },

  /** Whether the app (or the browser vault) makes PINs: older desktop apps do not advertise `generate.pin`, and get no PIN choice. */
  async 'generate.pin_supported'() {
    try { return { supported: (await agentFeatures({ automatic: true })).includes('generate.pin') }; } catch { return { supported: false }; }
  },

  /** The desktop app copies a password it just generated, out of clipboard history; on error the callout copies it. */
  async 'generate.copy'(msg, sender) {
    if (typeof msg.password !== 'string' || !msg.password || msg.password.length > MAX_GENERATED) {
      throw new PassError(ErrorCode.INVALID_PARAMS, 'password must be a generated password');
    }
    return callNew(() => agent('generate.copy', { password: msg.password, ...siteOfUse(sender?.tab) }));
  },

  /** A frame has a sign-in form in view (`cmd.login-frame`). Only its sender info says which site it is. */
  async 'frame.login'(msg, sender) {
    if (frameSearch && sender.tab?.id === frameSearch.tabId && msg.token === frameSearch.token && Number(sender.frameId) > 0) {
      frameSearch.found.set(sender.frameId, { frameId: sender.frameId, url: frameUrl(sender), area: Number(msg.area) || 0 });
    }
    return {};
  },

  async focus(msg, sender) {
    tabState(sender.tab.id).focus = { frameId: sender.frameId ?? 0, at: Date.now() };
    return {};
  },

  /** Shows the generate items in the context menu only over a password field; the frame checks its target again on click. */
  async 'menu.target'(msg) {
    setGenerateMenuVisible(msg.password === true);
    await setUsernameMenusVisible(msg.username === true);
    return {};
  },

  async 'generate.username'() {
    return callNew(() => agent('generate.username', {}));
  },

  /**
   * Only right after "Generate e-mail alias" was clicked in this frame: each alias is an account change at
   * the service, so a page can't make the content script create them.
   */
  async 'generate.email'(msg, sender) {
    const click = aliasClick;
    aliasClick = null;
    if (!click || click.tabId !== sender.tab?.id || click.frameId !== (sender.frameId ?? 0) || Date.now() - click.at > ALIAS_CLICK_TTL_MS) {
      throw new PassError(ErrorCode.INVALID_PARAMS, 'no alias requested', Reason.BAD_REQUEST);
    }
    const url = frameUrl(sender);
    if (!isWebUrl(url)) throw new PassError(ErrorCode.INVALID_PARAMS, 'not a web page', Reason.WEB_PAGES_ONLY);
    const params = { kind: 'alias', url };
    if ((await getSettings()).mentionWebsite) params.website = true;
    return callNew(() => withUnlock(() => agent('generate.email', params)));
  },

  async 'save.capture'(msg, sender) {
    const url = frameUrl(sender);
    if (!isWebUrl(url)) return {};
    const s = tabState(sender.tab.id);
    const username = typeof msg.username === 'string' ? msg.username.trim().slice(0, 512) : '';
    const password = typeof msg.password === 'string' ? msg.password.slice(0, 1024) : '';
    const origin = safeOrigin(url);
    if (!password) {
      if (username) await rememberUsername(s, sender, url, username, msg.step);
      return {};
    }
    const kind = msg.kind === 'change' || msg.kind === 'signup' ? msg.kind : 'login';
    const shownName = typeof msg.shown_username === 'string' ? msg.shown_username.trim().slice(0, 512) : '';
    const { name: user, guessed } = username ? { name: username, guessed: false } : earlierUsername(s, sender, origin, kind, shownName);
    const frameId = sender.frameId ?? 0;
    const before = saveOfFrame(s, frameId);
    if (before && before.kind !== 'login' && !expired(before) && before.password === password && safeOrigin(before.url) === origin
      && (!username || !before.username || before.guessed || sameName(username, before.username))) {
      // The same login once more (its password confirmed on a step of its own): one banner.
      const named = username && (!before.username || before.guessed);
      before.at = Date.now();
      if (named) renameSave(sender.tab.id, before, username);
      return { id: before.cap };
    }
    const entry = {
      url, username: user, guessed, password, kind,
      at: Date.now(), shown: false, token: crypto.randomUUID(), cap: crypto.randomUUID(),
      frameId, over: msg.over === true, vault: openVaultId(), form: typeof msg.form === 'string' ? msg.form.slice(0, 200) : '',
      filledItemId: s.fill && Date.now() - s.fill.at < 10 * 60_000 ? s.fill.itemId : null,
      canonical: sender.frameId === 0 ? canonicalOf(msg.canonical, url) : null,
    };
    // Submitted right after filling a fill-only login: its password may be what was captured.
    entry.noReveal = !!(entry.filledItemId && s.fill?.noReveal);
    putSave(s, entry);
    stayAwake();
    // Never keep a typed password around longer than the banner could need it.
    purgeLater(s, entry);
    entry.generated = !!s.generated && (await s.generated.matches(origin, password));
    if (!holds(s, entry)) return {}; // a newer submit meanwhile
    if (s.answered && await s.answered.matches(origin, password) && holds(s, entry)) { letGo(s, entry); return {}; }
    if (held.used(sender.tab.id, origin, { password, username: guessed ? '' : user, over: entry.over, cap: entry.cap })) saveHeld();
    const draft = activeDraft(s, url);
    // A sign-in with another password is another login: the draft stays as it is.
    // Nor is one that was sent already, with another password, or one of another sign-up: it is somebody's login by now.
    const same = !!draft && draft.hash === await passwordHash(origin, password);
    if (draft && (same || (!draft.sent && (entry.over || kind === 'change')))) {
      // Compared without the draft: a login that has this username is asked about, and the draft goes once it has the password.
      entry.ignoreId = draft.id;
      if (same) draft.sent = true;
      // A sign-up: the draft is this login and has what was sent, whatever comes of it. No unlock prompt here.
      if (same && kind !== 'change' && draft.kind !== 'change') entry.draftWork = updateDraft(url, draft, guessed ? '' : user, password);
    }
    return { id: entry.cap };
  },

  /** The page refused it, or the user gave it up: not offered, unless it already was. */
  async 'save.drop'(msg, sender) {
    const s = tabState(sender.tab.id);
    const save = saveOfFrame(s, sender.frameId ?? 0);
    if (save && !save.shown && msg.id === save.cap) { letGo(s, save); unwanted(sender.tab.id, save, { refused: true }); }
    return {};
  },

  /** The user went on from a page that still showed the form of the last sign-in: it was refused. */
  async 'save.refused'(msg, sender) {
    const s = tabState(sender.tab.id);
    const { save } = s;
    if (sender.frameId === 0 && save?.refused && !save.shown) { s.save = null; unwanted(sender.tab.id, save, { refused: true }); }
    return {};
  },

  /** A login typed in a frame was used: the top frame shows the banner, for a frame of its own origin. */
  async 'save.ready'(msg, sender) {
    const s = tabState(sender.tab.id);
    const save = saveOfFrame(s, sender.frameId ?? 0);
    if (!save || msg.id !== save.cap) return {};
    save.ready = true;
    bringForward(s, (x) => x === save);
    if (s.save === save) tellUsed(sender.tab.id);
    return {};
  },

  /** The frame with a login on its way is being left. It went on, or went away, or comes back with the form. */
  async 'save.left'(msg, sender) {
    const save = saveOfFrame(tabState(sender.tab.id), sender.frameId ?? 0);
    if (!save || save.shown || save.frameId === 0) return {};
    save.ready = true;
    followFrame(sender.tab.id, save);
    return {};
  },

  /** The answer to `save.look`: the sign-in forms the frame shows now. */
  async 'save.looked'(msg, sender) {
    const save = saveOfFrame(tabState(sender.tab.id), sender.frameId ?? 0);
    if (!save) return {};
    save.looked = refusedBy(save, msg) ? 'refused' : 'gone';
    return {};
  },

  /** Whether the top frame shows the save / update banner. Never returns the password (the edit frame asks: `save.edit-get`). */
  async 'save.query'(msg, sender) {
    if (sender.frameId !== 0) return null;
    const s = tabState(sender.tab.id);
    if (msg.recheck === true) return recheckSave(s, sender);
    if (typeof msg.id === 'string') bringForward(s, (x) => x.cap === msg.id);
    else if (msg.newDocument === true) {
      bringForward(s, (x) => x.frameId === 0); // the page's own first
      if (!s.save || expired(s.save)) bringForward(s, () => true);
    }
    const save = s.save;
    if (!save || Date.now() - save.at > offerLife(save)) return null;
    // Sites often pass through a page or two after a sign-in: the next page shows the banner that went away with the last.
    const again = save.shown && !save.held && msg.newDocument === true ? save.offered || save.asking : null;
    if (save.shown && !again) return null;
    // A sign-in form still on screen after a plain login usually means the password was wrong. After a
    // sign-up or password change, sites often redirect to their login page: offer the banner there.
    if (refusedBy(save, msg)) { save.refused = true; return null; }
    save.refused = false;
    if (!(await getSettings()).saveBanner) { s.save = null; return null; }
    const sameOrigin = safeOrigin(frameUrl(sender)) === safeOrigin(save.url);
    if (msg.sameDocument && !sameOrigin) return null;
    if (again) return again;
    save.shown = true;
    save.asking = offerOf(s, save, sender.tab.id); // a page that is left meanwhile leaves the answer to the next one
    return save.asking;
  },

  /** The banner's password check again (only codes come back), by its one-time token. Older banners sent the edited values. */
  async 'save.check'(msg, sender) {
    if (sender.frameId !== 0) return null;
    const save = tabState(sender.tab.id).save;
    if (!save || msg.token !== save.token || expired(save)) return null;
    return checkOf(save, sentValues(msg) ? editedValues(msg, save) : save.edits || {});
  },

  async 'save.commit'(msg, sender) {
    const s = tabState(sender.tab.id);
    const save = s.save;
    if (!save || msg.token !== save.token || expired(save)) {
      throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    }
    const edited = sentValues(msg) ? editedValues(msg, save) : save.edits || { changed: false };
    await heldDone(sender.tab.id, safeOrigin(save.url));
    const [forgotten, cleared] = [timesForgotten, timesCleared];
    // This is the save of a password kept while locked: its unlock must not save it a second time.
    const kept = held.pullFor(sender.tab.id, safeOrigin(save.url), save);
    let res;
    try {
      res = await committing(s, save, () => commitSave(s, save, edited, msg.vault));
    } catch (err) {
      if (forgotten === timesForgotten) held.putBack(kept);
      // Another vault: they wait for theirs.
      else if (cleared === timesCleared) held.putBack(kept.filter((x) => x.vault));
      throw err;
    }
    if (!res.ask) { askNext(s, sender.tab.id); return res; }
    if (s.save) setAside(s, s.save); // one sent meanwhile is asked about after it
    s.save = save;
    held.putBack(kept);
    if (kept.length) await saveHeld(); // the unlock is over: safe as a login of its own until the answer
    return { ask: await bannerInfo(save, res.ask) };
  },

  /** Undo on an auto-saved submit's notice: the new login goes to the trash. */
  async 'save.undo'(msg, sender) {
    const s = tabState(sender.tab.id);
    const done = s.autoSaved;
    if (sender.frameId !== 0 || !done || typeof msg.token !== 'string' || msg.token !== done.token ||
        Date.now() - done.at > AUTO_UNDO_MS) {
      throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to undo', Reason.NOTHING_TO_UNDO);
    }
    s.autoSaved = null;
    await editCall('logins.delete', { url: done.url, id: done.id });
    refreshActiveBadges();
    return { undone: 'saved' };
  },

  /**
   * Saves a password Passyble just generated and filled as a login of the frame's site, so it is never
   * lost if the sign-up fails half-way. Later calls in the same tab and site update it.
   */
  async 'draft.save'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (!password || password.length > FIELD_LIMITS.password) throw badParams('Bad password');
    const username = typeof msg.username === 'string' ? msg.username.trim().slice(0, FIELD_LIMITS.username) : '';
    const kind = msg.kind === 'change' ? 'change' : 'signup';
    const s = tabState(sender.tab.id);
    const origin = safeOrigin(url);
    await rememberGenerated(s, url, password);
    await heldDone(sender.tab.id, origin);
    const before = timesForgotten;
    const { name, guessed } = username ? { name: username, guessed: false } : earlierUsername(s, sender, origin, kind);
    try {
      const res = await writeDraft(s, { url, username: name, password, kind, guessed });
      held.pullLast(sender.tab.id, origin, { unused: true });
      held.forget(sender.tab.id, origin, password);
      return res;
    } catch (err) {
      // Locked, or the app isn't running: kept in memory and saved at the next unlock, without asking for one now.
      const { code, reason } = PassError.from(err);
      if (code !== ErrorCode.LOCKED && (code !== ErrorCode.AGENT_UNAVAILABLE || reason === Reason.APP_FROZEN)) throw err;
      if (timesForgotten !== before) throw err;
      const kept = held.keep({ tabId: sender.tab.id, frameId: sender.frameId ?? 0, documentId: sender.documentId, origin, url, username: name, password, kind, guessed });
      stayAwake();
      kept.vault = openVaultId();
      const vault = await kept.vault;
      // Read after a switch it may be the new one's.
      if (timesForgotten !== before) { held.remove(kept); throw err; }
      kept.vault = vault;
      if (code !== ErrorCode.LOCKED) throw err;
      return { held: true };
    }
  },

  /** "Unlock" on the notice of a password kept while locked. */
  async 'draft.unlock'(msg, sender) {
    let opts = null;
    try { opts = await contentHandlers['unlock.options']({}, sender); } catch { /* the app's own prompt */ }
    if (opts?.inline && !opts.hello) return openUnlockForm(sender.tab);
    return opts?.inline ? contentHandlers['unlock.hello']({}, sender) : contentHandlers.unlock({}, sender);
  },

  /**
   * "Try again" on the notice that a kept password isn't saved yet, or (`vault`) Save on the one that names the open
   * vault. `held`: locked again, it waits for the unlock. Else the outcome comes as the next notice.
   */
  async 'draft.retry'(msg, sender) {
    const origin = safeOrigin(frameUrl(sender));
    held.tryAgain(sender.tab.id, origin, { intoAsked: msg.vault === true });
    unavailableUntil = 0; // the user asks: not put off
    const err = await saveHeld();
    if (!err || !held.waits(sender.tab.id, origin)) return {};
    if (err.code === ErrorCode.LOCKED) return { held: true };
    throw err;
  },

  /** A generated password was filled here: its submit is saved as a new login without asking. Kept as a hash, in memory, for 30 minutes. */
  async 'generate.filled'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (!password || password.length > FIELD_LIMITS.password) throw badParams('Bad password');
    // A PIN is no login's password: only the options are kept.
    if (msg.mode !== 'pin') {
      await rememberGenerated(tabState(sender.tab.id), url, password);
      noteGenerated(password, sender.tab).catch(() => {});
      if (typeof msg.symbols === 'boolean') await rememberSymbols(url, msg.symbols).catch(() => {});
    }
    if (msg.options && typeof msg.options === 'object' && !Array.isArray(msg.options)) await rememberOptions(msg.options).catch(() => {});
    return {};
  },

  /** Whether a password the user pasted is one Passyble generated and copied a moment ago (popup, shortcut). */
  async 'generate.pasted'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (!password || password.length > FIELD_LIMITS.password || !(await copied.matches(COPIED, password))) return { generated: false };
    await rememberGenerated(tabState(sender.tab.id), url, password);
    return { generated: true };
  },

  async 'draft.undo'(msg, sender) {
    const url = requireWebUrl(frameUrl(sender));
    const s = tabState(sender.tab.id);
    await heldDone(sender.tab.id, safeOrigin(url));
    // `unused`: another password took its place in the field. One that was sent already stays all the same.
    const unused = msg.unused === true;
    if (msg.id === undefined && held.pullLast(sender.tab.id, safeOrigin(url), { unused })) return { deleted: true };
    const draft = activeDraft(s, url);
    if (unused && draft?.sent) return { deleted: false };
    if (!draft || (msg.id !== undefined && String(msg.id) !== draft.id)) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to undo', Reason.NOTHING_TO_UNDO);
    await editCall('logins.delete', { url, id: draft.id });
    s.draft = null;
    refreshActiveBadges();
    return { deleted: true };
  },

  /**
   * A login of another site, only after the popup asked for exactly this login in this tab moments ago
   * (`popup.fill-cross`); the agent asks the user before it releases it.
   */
  async 'logins.fill_cross'(msg, sender) {
    const s = tabState(sender.tab.id);
    let pending;
    if (msg.similar === true) {
      const offer = s.similar;
      const hit = offer && offer.frameId === (sender.frameId ?? 0) && offer.origin === safeOrigin(frameUrl(sender)) &&
        Date.now() - offer.at < SIMILAR_TTL_MS ? offer.items.get(String(msg.id)) : null;
      if (!hit) throw new PassError(ErrorCode.NOT_FOUND, 'Pick the login in the Passyble menu first', Reason.PICK_IN_POPUP);
      pending = { id: String(msg.id), at: Date.now(), title: hit.title, domain: hit.domain, lookalike: '' };
    } else {
      pending = s.crossFill;
      s.crossFill = null; // one fill per request
      if (!pending || pending.id !== String(msg.id) || Date.now() - pending.at > CROSS_FILL_TTL_MS) {
        throw new PassError(ErrorCode.NOT_FOUND, 'Pick the login in the Passyble popup first', Reason.PICK_IN_POPUP);
      }
    }
    const url = requireWebUrl(frameUrl(sender));
    const fillCross = async () => {
      if (!(await inBrowserMode())) return agent('logins.fill_cross', { url, id: pending.id });
      await requireUnlocked();
      await askUser('cross', { title: pending.title, domain: pending.domain, lookalike: pending.lookalike || '', url });
      return agent('logins.fill_cross', { url, id: pending.id }, { confirmed: true });
    };
    const res = await callNew(() => withUnlock(fillCross, { forItem: pending.id }));
    if (!res?.cross) recordFill(sender.tab.id, pending.id, { skipped: false });
    else await offerCrossLink(sender, pending, res, url);
    await rememberFilled(sender, pending.id, res, res?.cross === true);
    // The agent's token for "Add <site> to this login" stays here; the page's frame never sees it.
    if (res && typeof res === 'object' && 'add_url_token' in res) {
      const { add_url_token: _token, ...rest } = res;
      return rest;
    }
    return res;
  },

  /** Logins of similar sites for the in-page menu (never a lookalike); a pick is a cross fill offered to this frame only. */
  async 'menu.similar'(msg, sender) {
    const url = frameUrl(sender);
    const none = { items: [], vaults: [], search: false, name: '' };
    if (!isWebUrl(url)) return none;
    let features;
    try { features = await agentFeatures(); } catch { return none; }
    const search = features.includes('logins.search');
    const s = tabState(sender.tab.id);
    s.similar = null;
    if (!features.includes('logins.similar')) return { ...none, search };
    let res;
    try {
      res = await agent('logins.similar', { url, limit: SIMILAR_LIMIT });
    } catch {
      return { ...none, search };
    }
    const items = (Array.isArray(res?.items) ? res.items : [])
      .filter((it) => it && typeof it.id === 'string' && it.id && !it.lookalike)
      .slice(0, SIMILAR_LIMIT)
      .map((it) => ({ id: it.id, title: label(it.title), username: label(it.username), domain: label(it.domain),
        has_totp: it.has_totp === true, vault_id: typeof it.vault_id === 'string' ? it.vault_id : null }));
    const name = label(res?.name).slice(0, 128);
    s.similar = { frameId: sender.frameId ?? 0, origin: safeOrigin(url), name, at: Date.now(),
      items: new Map(items.map((it) => [it.id, { title: it.title, domain: it.domain }])) };
    return { items, vaults: Array.isArray(res?.vaults) ? res.vaults : [], locked: res?.locked === true, search, name };
  },

  async 'menu.search'(msg, sender) {
    const url = frameUrl(sender);
    const s = tabState(sender.tab.id);
    const name = s.similar && Date.now() - s.similar.at < SIMILAR_TTL_MS ? s.similar.name : '';
    const query = (name || hostOf(url).replace(/^www\./, '')).slice(0, 128);
    popupSearch = query.length >= 2 ? { tabId: sender.tab.id, query, at: Date.now() } : null;
    if (typeof ext.action?.openPopup !== 'function') return { opened: false };
    try {
      await ext.action.openPopup(typeof sender.tab?.windowId === 'number' ? { windowId: sender.tab.windowId } : undefined);
      return { opened: true };
    } catch {
      return { opened: false };
    }
  },

  /** "Use this login on <site> too?" after a cross fill, shown once per offer. No secret in the answer. */
  async 'cross.query'(msg, sender) {
    if ((sender.frameId ?? 0) !== 0) return null;
    const offer = liveCrossOffer(tabState(sender.tab.id));
    if (!offer || offer.answered || offer.shown || !(await getSettings()).saveBanner) return null;
    offer.shown = true;
    return crossInfo(offer);
  },

  async 'cross.add'(msg, sender) {
    const offer = crossOfferFor(sender, msg);
    const res = await addPage(offer, offer.id);
    refreshActiveBadges();
    return { added: res?.added !== false, title: typeof res?.title === 'string' ? res.title : offer.title };
  },

  async 'cross.copy'(msg, sender) {
    const offer = crossOfferFor(sender, msg);
    if (!offer.password) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    const params = { url: offer.url, username: offer.username, password: offer.password };
    // Asked about like a submitted login when that username has one here already.
    const save = { ...params, kind: 'login', guessed: false, generated: false, frameId: 0, at: Date.now(), shown: false,
      token: crypto.randomUUID(), cap: crypto.randomUUID(), vault: openVaultId(), filledItemId: null, canonical: null, form: '' };
    const forgotten = timesForgotten;
    const res = await withUnlock(() => addLogin(save, params));
    if (res?.ask && forgotten !== timesForgotten) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    offer.answered = 'copied';
    forgetCrossSecrets(offer);
    if (res?.ask) {
      const s = tabState(sender.tab.id);
      s.crossOffer = null; // the form's submit is asked about as any other
      putSave(s, save);
      purgeLater(s, save);
      return { ask: await bannerInfo(save, res.ask) };
    }
    refreshActiveBadges();
    return { id: res?.id ?? null, unchanged: res?.unchanged === true };
  },

  async 'cross.dismiss'(msg, sender) {
    const offer = liveCrossOffer(tabState(sender.tab.id));
    if ((sender.frameId ?? 0) === 0 && offer && typeof msg.token === 'string' && msg.token === offer.token) {
      offer.answered ||= 'dismissed';
      forgetCrossSecrets(offer);
    }
    return {};
  },

  /**
   * "Update login" on "Update this login?" by the card's one-time token. A cross-filled login gets the page
   * added first (`logins.add_url`), so it can be changed from it. The captured password is dropped first.
   */
  async 'changed.update'(msg, sender) {
    const { s, save, changed } = changedFor(sender, msg);
    if (!changed.canUpdate) throw new PassError(ErrorCode.READ_ONLY, "This login is in a vault you can't change");
    const fields = {};
    if (changed.username) fields.username = changed.username;
    if (changed.password) fields.password = save.password;
    const res = await committing(s, save, async () => {
      if (changed.offer && !changed.added) {
        await addPage(changed.offer, changed.id);
        changed.added = true;
      }
      return editCall('logins.update', { url: save.url, id: changed.id, fields }, { forItem: changed.id });
    });
    refreshActiveBadges();
    return { updated: true, title: typeof res?.title === 'string' ? res.title : changed.title };
  },

  /** "Save as new login" on that card; never with the password of a fill-only login nobody changed. */
  async 'changed.save'(msg, sender) {
    const { s, save, changed } = changedFor(sender, msg);
    if (!changed.canCopy) throw new PassError(ErrorCode.FILL_ONLY, 'This login can be filled but not shown or copied');
    const params = { url: save.url, username: save.username, password: save.password, only_new: true };
    if (save.canonical) params.canonical_url = save.canonical;
    const forgotten = timesForgotten;
    let res;
    let ask = null;
    try {
      res = await committing(s, save, () => withUnlock(() => agent('logins.save', params)));
    } catch (err) {
      if (PassError.from(err).code !== ErrorCode.ALREADY_EXISTS) throw err;
      ask = await updateInstead(save);
      if (!ask || expired(save) || forgotten !== timesForgotten) throw err;
      if (s.save) setAside(s, s.save);
      s.save = save;
    }
    if (changed.offer) {
      changed.offer.answered = 'copied';
      forgetCrossSecrets(changed.offer);
    }
    if (ask) return { ask };
    refreshActiveBadges();
    return { id: res?.id ?? null, unchanged: res?.unchanged === true };
  },

  async 'changed.dismiss'(msg, sender) {
    const s = tabState(sender.tab.id);
    const save = s.save;
    if ((sender.frameId ?? 0) !== 0 || !save?.changed || typeof msg.token !== 'string' || msg.token !== save.token) return {};
    s.save = null;
    if (save.changed.offer) {
      save.changed.offer.answered ||= 'dismissed';
      forgetCrossSecrets(save.changed.offer);
    }
    return {};
  },

  /** "Never for this site": stores the browser-reported URL of the submitting frame, never what the page sends. */
  async 'save.never'(msg, sender) {
    if (sender.frameId !== 0) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    const s = tabState(sender.tab.id);
    const save = s.save;
    if (!save || msg.token !== save.token) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    const site = await addNeverSave(save.url);
    s.save = null;
    unwanted(sender.tab.id, save);
    askNext(s, sender.tab.id);
    if (!site) throw new PassError(ErrorCode.NOT_FOUND, 'Passyble only works on http(s) pages', Reason.WEB_PAGES_ONLY);
    return { site };
  },

  async 'save.dismiss'(msg, sender) {
    const s = tabState(sender.tab.id);
    const save = s.save;
    s.save = null;
    if (save && msg.answered === true) {
      s.answered ??= createGeneratedPasswords({ ttl: ANSWERED_MS });
      await s.answered.remember(safeOrigin(save.url), save.password);
      unwanted(sender.tab.id, save);
    }
    askNext(s, sender.tab.id);
    return {};
  },

  async 'clipboard.copied'(msg, sender) {
    if (msg.generated === true) noteGenerated(msg.value, sender.tab).catch(() => {});
    return clipboardCopied(msg);
  },

  /** The packaged UI font, read here so the page never fetches it. */
  async 'ui.font'() {
    return uiFont();
  },

  // ---- cards and addresses: the URL is the asking frame's own (also in a cross-origin payment iframe) ----

  async 'forms.features'() {
    return formFeatures({ automatic: true });
  },

  async 'cards.list'(msg, sender) {
    const url = await formUrl(sender);
    return callNew(() => agent('cards.list', { url }, { automatic: !!msg.automatic }));
  },

  /** The desktop app asks "Fill <card> on <site>?" every time; `top_url` (another page above this frame) is shown there. */
  async 'cards.fill'(msg, sender) {
    const url = await formUrl(sender);
    const params = { url, id: itemId(msg.id) };
    const top = sender.tab?.url;
    if ((sender.frameId ?? 0) !== 0 && isWebUrl(top) && safeOrigin(top) !== safeOrigin(url)) params.top_url = top;
    if (await inBrowserMode()) return withUnlock(() => browserCardFill(params));
    return callNew(() => withUnlock(() => agent('cards.fill', params)));
  },

  async 'identities.list'(msg, sender) {
    const url = await formUrl(sender);
    return callNew(() => agent('identities.list', { url }, { automatic: !!msg.automatic }));
  },

  async 'identities.fill'(msg, sender) {
    const url = await formUrl(sender);
    return callNew(() => withUnlock(() => agent('identities.fill', { url, id: itemId(msg.id) })));
  },

  async 'passkey.create'(msg, sender) {
    await noPasskeysInBrowser();
    return passkeyRequest('create', msg, sender);
  },

  async 'passkey.get'(msg, sender) {
    await noPasskeysInBrowser();
    return passkeyRequest('get', msg, sender);
  },

  /**
   * Passkey names for the page's pending request; never a prompt. `automatic: false` (the user waits)
   * asks even right after Passyble was found not running.
   */
  async 'passkey.find'(msg, sender) {
    await noPasskeysInBrowser();
    const { origin, host } = passkeyOrigin(msg, sender);
    const o = msg.options && typeof msg.options === 'object' ? msg.options : {};
    return callNew(() => agent('passkey.find', {
      origin,
      rpId: String(o.rpId || host),
      allowCredentials: credList(o.allowCredentials),
    }, { automatic: msg.automatic !== false }));
  },

  /**
   * "Open Passyble" in the passkey card: a fresh native host starts the desktop app. A content script asks
   * for it, so the restart happens at most once in PASSKEY_START_MS whatever a page sends.
   */
  async 'passkey.start_app'() {
    await noPasskeysInBrowser();
    try {
      return { locked: !!(await agent('status')).locked };
    } catch (err) {
      if (PassError.from(err).code !== ErrorCode.AGENT_UNAVAILABLE || isHostMissing(err)) throw err;
      if (Date.now() - passkeyStartAt < PASSKEY_START_MS) throw err;
    }
    passkeyStartAt = Date.now();
    client.disconnect();
    unavailableUntil = 0;
    const status = await agent('status');
    refreshActiveBadges();
    return { locked: !!status.locked };
  },

  async 'passkey.create_options'(msg, sender) {
    await noPasskeysInBrowser();
    const { origin, host } = passkeyOrigin(msg, sender);
    const o = msg.options && typeof msg.options === 'object' ? msg.options : {};
    return callNew(() => agent('passkey.create_options', {
      origin,
      rpId: String(o.rpId || host),
      userName: String(o.userName ?? '').slice(0, 512),
      excludeCredentials: credList(o.excludeCredentials),
    }));
  },
};

/**
 * What the save banner offers for a captured submit. The agent compares with the saved logins
 * (`logins.save_check`), so stored passwords never come to the browser; older apps fall back to `logins.find`.
 */
/**
 * Runs a save of the captured login. The password leaves memory first, and comes back only when nothing was saved for
 * a reason that can pass (`canTryAgain`), so a declined unlock or a closed app doesn't lose what was typed.
 */
async function committing(s, save, run) {
  s.save = null;
  const before = timesForgotten;
  save.stillWanted = async () => {
    if (timesForgotten === before && !(await inOtherVault(save, { surely: true })) && timesForgotten === before) return;
    throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
  };
  try {
    return await run();
  } catch (err) {
    if (canTryAgain(PassError.from(err)) && !s.save && !expired(save) && timesForgotten === before) s.save = save;
    throw err;
  }
}

/** Only adds: a login of this username that came since the question (a sync) is answered as `{ ask: decided }`, unchanged. */
async function addLogin(save, params) {
  try {
    return await agent('logins.save', { ...params, only_new: true });
  } catch (err) {
    if (PassError.from(err).code !== ErrorCode.ALREADY_EXISTS) throw err;
    const decided = await saveDecision(save);
    if (decided?.action === 'update_password' && decided.id) return { ask: decided };
    if (!save.ignoreId || decided?.action !== 'save_new') throw err;
    // It is the draft of this same form.
    await save.stillWanted?.();
    const { vault, ...rest } = params;
    return agent('logins.save', { ...rest, id: save.ignoreId });
  }
}

/** A saved login changes only by its own Update: `save.commit` asks that question next. */
async function askInstead(save, target, decided) {
  await save.stillWanted();
  const own = target.password !== save.password;
  Object.assign(save, { username: target.username, password: target.password, decided: false, ...(own ? { generated: false } : {}) });
  return { ask: decided };
}

async function commitSave(s, save, edited, chosen) {
  const target = { ...save, ...edited };
  const params = { url: save.url, username: target.username, password: target.password };
  if (save.canonical) params.canonical_url = save.canonical;
  const vault = chosenVault(save.vaultChoice, chosen);
  let action = save.action;
  if (!save.decided || edited.changed) {
    const decided = await withUnlock(async () => { await save.stillWanted(); return saveDecision(target); });
    action = decided.action;
    if (decided.action === 'none') {
      await dropDraft(s, save, decided, target.password);
      return { id: decided.id ?? null, unchanged: true, action };
    }
    if ((decided.action === 'update_password' || decided.action === 'update_username') && decided.id) {
      if (!save.decided || save.action !== decided.action || save.id !== decided.id) {
        // The click was on another question.
        return askInstead(save, target, decided);
      }
      params.id = decided.id;
    }
    if (decided.action === 'update_username') params.update = 'username';
  } else if (save.id) {
    params.id = save.id;
    if (save.action === 'update_username') params.update = 'username';
  }
  if (vault && !params.id) params.vault = vault;
  // Its draft has this password already, or was filled in the same form before the user typed over it: it becomes this
  // login, not a second one.
  const { draft } = s;
  if (!vault && !params.id && save.ignoreId && draft?.id === save.ignoreId && save.kind === 'signup' && draft.kind === 'signup'
    && (save.over || draft.hash === await passwordHash(draft.origin, save.password))) params.id = draft.id;
  const res = await withUnlock(async () => { await save.stillWanted(); return params.id ? agent('logins.save', params) : addLogin(target, params); });
  if (res.ask) return askInstead(save, target, res.ask);
  // A change saves to its login, so its draft copy goes, unless the draft is that login now.
  if (save.ignoreId && res?.id != null && String(res.id) === save.ignoreId) keepDraft(s, save.url, save.ignoreId);
  else await dropDraft(s, save, { id: res?.id, ignored: save.ignoreId }, target.password);
  refreshActiveBadges();
  return { ...res, action };
}

/** What the top frame shows for `save`: the banner, a card, the notice of a login saved already, or null. */
async function offerOf(s, save, tabId) {
  const offer = liveCrossOffer(s);
  const filled = takeFilled(s, save, offer);
  const changes = filled ? await changesOf(filled, save) : null;
  if (offer && !changes && await crossSubmitted(offer, save)) {
    if (s.save === save) s.save = null;
    if (offer.answered) return null;
    offer.shown = true;
    return { cross: crossInfo(offer) };
  }
  await heldDone(tabId, safeOrigin(save.url));
  if (await inOtherVault(save)) { if (s.save === save) s.save = null; return null; }
  const inDraft = save.draftWork ? await save.draftWork : false;
  // A password Passyble generated on a "never save" site was the user's choice: saved all the same.
  if (!save.generated && (await isNeverSave(save.url))) { s.save = null; return null; }
  let decided;
  try {
    decided = await saveDecision(save);
  } catch (err) {
    if (inDraft) { s.save = null; return null; }
    const e = PassError.from(err);
    const silent = e.code === ErrorCode.TIMEOUT || e.reason === Reason.APP_FROZEN;
    // The app is there but silent, or it isn't running and the password exists nowhere else: offered, Save decides then.
    if (e.code !== ErrorCode.LOCKED && !silent && !(save.generated && canTryAgain(e))) { s.save = null; return null; }
    // Locked: the agent can't compare passwords. If the list says it may be saved already, wait for the
    // unlock (recheckSave); otherwise offer Save, which unlocks and decides then.
    if (e.code === ErrorCode.LOCKED && await mayBeSaved(save)) { save.shown = false; save.held = true; return null; }
    decided = null;
  }
  if (changes && changedPlan({ decided, filledId: filled.itemId, changes }) === 'card') {
    const card = await changedCard(save, filled, changes, decided, filled.cross ? offer : null);
    if (card) {
      save.offered = { changed: card };
      return save.offered;
    }
  }
  if (decided?.action === 'none') {
    // Already saved (another login has this password): a draft of it is a duplicate.
    // Without a username typed that is no proof: the draft has what was sent, and stays.
    if (!inDraft || (save.username && !save.guessed)) await dropDraft(s, save, decided);
    s.save = null;
    return null;
  }
  // A sign-up's draft is its login already: nothing to ask or to tell, but a username that is only guessed.
  if (inDraft && decided?.action !== 'update_password' && !(save.guessed && save.username)) { s.save = null; return null; }
  if (save.generated) {
    const done = await autoSave(s, save, decided);
    if (done) return done;
  }
  return bannerInfo(save, decided);
}

/** `ignored` in the answer: the draft it was made without. Asked again when the draft was written meanwhile. */
async function saveDecision(save) {
  for (;;) {
    const ignored = save.ignoreId || null;
    const decided = await askDecision(save);
    if ((save.ignoreId || null) === ignored) return decided && { ...decided, ignored };
  }
}

async function askDecision(save) {
  const params = { url: save.url, username: save.username, password: save.password, kind: save.kind };
  if (save.filledItemId) params.filled_id = save.filledItemId;
  if (save.ignoreId) params.ignore_id = save.ignoreId;
  if (save.canonical) params.canonical_url = save.canonical;
  try {
    return await agent('logins.save_check', params);
  } catch (err) {
    const e = PassError.from(err);
    if (!(e.code === ErrorCode.INVALID_PARAMS && /unknown method/i.test(e.message))) throw e;
  }
  const items = ((await agent('logins.find', { url: save.url })).items || []).filter((it) => String(it.id) !== save.ignoreId);
  const lower = save.username.toLowerCase();
  let match = (save.username && items.find((it) => (it.username || '').toLowerCase() === lower)) || null;
  if (!match && save.kind === 'change') {
    match = items.find((it) => it.id === save.filledItemId) || (items.length === 1 ? items[0] : null);
  }
  return match ? { action: 'update_password', id: match.id, title: match.title } : { action: 'save_new' };
}

/**
 * What the save banner shows (`decided` null while locked). Never the password: a closed shadow root hides an
 * input's value but not the keys typed into it. The edit frame (an extension page) gets it via `save.edit-get`.
 */
async function bannerInfo(save, decided) {
  save.held = false;
  save.shown = true;
  save.token = crypto.randomUUID(); // a click on the banner before this one doesn't answer this one
  save.decided = !!decided;
  save.id = decided?.id || null;
  save.action = decided?.action || 'save_new';
  save.edits = null;
  const mode = { update_password: 'update', update_username: 'username' }[save.action] || 'save';
  const out = { mode, host: hostOf(save.url), username: save.username,
    title: mode === 'save' ? null : decided.title ?? null, token: save.token, editable: true };
  // A lookalike of one of the user's sites: the banner warns. Only the site's name goes to the page.
  const lookalike = mode === 'save' ? lookalikeDomain(decided?.lookalike) : '';
  if (lookalike) out.lookalike = lookalike;
  save.vaultChoice = mode === 'save' ? newLoginVaultChoice(decided) : null;
  if (save.vaultChoice) out.vaults = save.vaultChoice;
  const updated = decided?.vault;
  if (mode !== 'save' && updated && updated.home !== true && typeof updated.name === 'string') out.vault_name = updated.name.slice(0, 120);
  out.check = await passwordCheck({ password: save.password, username: save.username, url: save.url, id: save.id });
  save.check = out.check;
  save.offered = out;
  return out;
}

function sameName(a, b) {
  const x = String(a ?? '').trim().toLowerCase();
  return x !== '' && x === String(b ?? '').trim().toLowerCase();
}

/**
 * While locked: whether the submitted login may already be saved, from the soft lock's list (no passwords).
 * A password change form is never held, so its new password is not lost.
 */
async function mayBeSaved(save) {
  if (save.kind === 'change') return false;
  let res;
  try { res = await agent('logins.find', { url: save.url }); } catch { return false; }
  if (res?.locked !== true) return false;
  const items = Array.isArray(res.items) ? res.items.filter((it) => it.id !== save.ignoreId) : [];
  const anyone = !save.username.trim();
  return items.some((it) => it.id === save.filledItemId || anyone || sameName(it.username, save.username));
}

/** After an unlock, asks each tab whose captured login waits for it to check again (`save.recheck`). */
async function recheckSaves() {
  cardSave.recheckAll();
  if (held.size) saveHeld();
  for (const [tabId, s] of tabs) {
    if (!awaitsUnlock(s.save)) continue;
    heldDone(tabId, safeOrigin(s.save.url))
      .then(() => ext.tabs.sendMessage(tabId, { type: 'save.recheck' }, { frameId: 0 })).catch(() => {});
  }
}

function awaitsUnlock(save) {
  return !!save && !save.decided && !save.rechecked && (save.held || save.shown) && !expired(save);
}

async function recheckSave(s, sender) {
  const save = s.save;
  if (!awaitsUnlock(save)) return null;
  await heldDone(sender.tab.id, safeOrigin(save.url));
  const other = await inOtherVault(save);
  if (s.save !== save) return null;
  if (other) { s.save = null; return { close: true }; }
  let decided;
  try { decided = await saveDecision(save); } catch { return null; }
  if (s.save !== save) return null; // saved, dismissed or replaced meanwhile
  save.rechecked = true;
  if (decided?.action === 'none') {
    await dropDraft(s, save, decided);
    s.save = null;
    return save.held ? null : { close: true };
  }
  if (save.ignoreId && decided?.action === 'save_new' && s.draft?.id === save.ignoreId && save.generated && save.kind !== 'change'
    && !(save.guessed && save.username)) {
    if (save.username && !s.draft.named) await nameDraft(save.url, s.draft, save.username);
    s.save = null;
    return save.held ? null : { close: true };
  }
  if (save.generated) {
    const done = await autoSave(s, save, decided);
    if (done) return save.held ? done : { close: true, ...done };
  }
  if (!save.held) return null;
  if (!save.generated && (await isNeverSave(save.url))) { s.save = null; return null; }
  return bannerInfo(save, decided);
}

/** The username of a step without a password: for the step after it, and for a login sent before it. */
async function rememberUsername(s, sender, url, username, step = '') {
  const origin = safeOrigin(url);
  s.identifier = { username, origin, step, at: Date.now() };
  // Only a sign-up's own step names another tab's, and what was sent before it: a sign-in's is somebody with an account.
  if (step === 'signup') {
    rememberSignupName(nameKey(sender, origin), username);
    held.name(sender.tab.id, origin, username);
    const draft = activeDraft(s, url);
    if (draft && !draft.named && draft.kind !== 'change') await nameDraft(url, draft, username);
  }
  const save = s.save;
  if (save && step !== 'login' && save.kind === 'signup' && (!save.username || save.guessed) && !expired(save) && safeOrigin(save.url) === origin) renameSave(sender.tab.id, save, username, step !== 'signup');
}

/**
 * `kind`: another tab's first step counts for a sign-up only, and only until this tab says something else (`guessed`).
 * `shown`: the account the page itself names.
 */
function earlierUsername(s, sender, origin, kind, shown = '') {
  const last = s.identifier;
  const age = last ? Date.now() - last.at : Infinity;
  // For a new password only a sign-up's step is sure: another one's account may not be the one signed up for right after.
  if (last?.origin === origin && age < IDENTIFIER_TTL_MS) return { name: last.username, guessed: kind !== 'login' && last.step !== 'signup' };
  if (shown) return { name: shown, guessed: false };
  if (age < IDENTIFIER_ELSEWHERE_MS) return { name: last.username, guessed: true };
  const other = kind === 'signup' ? signupNames.get(nameKey(sender, origin)) : null;
  return { name: other && Date.now() - other.at < IDENTIFIER_TTL_MS ? other.username : '', guessed: true };
}

/** The user said no to `save`, or its sign-in was refused: a copy kept for the unlock goes too. */
function unwanted(tabId, save, { refused = false } = {}) {
  // Refused: the next try may have another password, for the same draft.
  const draft = tabs.get(tabId)?.draft;
  if (refused && draft && draft.id === save.ignoreId) draft.sent = false;
  if (!refused || save.kind === 'login') held.forget(tabId, safeOrigin(save.url), save.password);
  // The generated password it was typed over waited for this answer.
  if (held.all().some((x) => x.replaced === save.cap)) saveHeld();
}

/** The username became known after the password: decided again, and a banner on screen shows it. */
function renameSave(tabId, save, username, guessed) {
  save.username = username;
  save.guessed = guessed;
  if (!save.shown || save.edits?.username !== undefined) return;
  save.shown = false;
  save.decided = false;
  save.offered = null;
  save.rechecked = false;
  tellUsed(tabId);
}

function tellUsed(tabId) {
  Promise.resolve(ext.tabs.sendMessage(tabId, { type: 'save.used' }, { frameId: 0 })).catch(() => {});
}

/**
 * Whether the page's sign-in forms say the login was refused: its own form is back, or a form has its username, or this
 * is the sign-in page. Another form (a partner's, a newsletter's) says nothing. Sign-ups are never refused by a form.
 */
function refusedBy(save, msg) {
  if (msg.loginFormVisible !== true || save.kind !== 'login') return false;
  if (!Array.isArray(msg.forms) || !save.form || msg.loginPath === true) return true;
  return msg.forms.some((f) => f?.form === save.form || sameName(f?.username, save.username));
}

const FRAME_LOOKS_MS = [600, 900, 1200, 1500];

/** The frame of `save` was left: its next page says whether the form is back; no answer, and the frame is gone. */
async function followFrame(tabId, save) {
  save.looked = '';
  for (const ms of FRAME_LOOKS_MS) {
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    if (!holds(tabs.get(tabId), save) || save.shown) return;
    await Promise.resolve(ext.tabs.sendMessage(tabId, { type: 'save.look' }, { frameId: save.frameId })).catch(() => {});
    if (save.looked) break;
  }
  const s = tabs.get(tabId);
  if (!holds(s, save) || save.shown) return;
  if (save.looked === 'refused') { letGo(s, save); unwanted(tabId, save, { refused: true }); return; }
  save.ready = true;
  bringForward(s, (x) => x === save);
  if (s.save === save) tellUsed(tabId);
}

/** Writes the login of a generated password: the tab's draft of this site, or a new one. Never asks for an unlock. */
async function writeDraft(s, { url, username: name, password, kind, guessed = false }) {
  const username = guessed ? '' : name; // the banner asks about a guess
  const draft = activeDraft(s, url);
  const hash = await passwordHash(safeOrigin(url), password);
  // One that was sent is a login by now: another password doesn't overwrite it.
  if (draft && (!draft.sent || draft.hash === hash)) {
    try {
      const res = await editAgent('logins.update', { url, id: draft.id, fields: { password, ...(username ? { username } : {}) } });
      Object.assign(draft, { at: Date.now(), named: draft.named || !!username, hash });
      return { id: draft.id, created: false, title: res?.title ?? null };
    } catch (err) {
      const { code } = PassError.from(err);
      if (code !== ErrorCode.NOT_FOUND && code !== ErrorCode.URL_MISMATCH) throw err;
      s.draft = null;
    }
  }
  const fields = { password, username };
  if (kind === 'change') fields.title = t('bgNewPasswordTitle', hostOf(url).replace(/^www\./, ''));
  const res = await editAgent('logins.create', { url, fields });
  s.draft = { id: String(res.id), origin: safeOrigin(url), kind, at: Date.now(), named: !!username, hash, sent: false };
  stayAwake();
  refreshActiveBadges();
  return { id: s.draft.id, created: true, title: res?.title ?? null };
}

async function nameDraft(url, draft, username) {
  try {
    await agent('logins.update', { url, id: draft.id, fields: { username } });
    draft.named = true;
  } catch { /* locked: the submit's own update has it */ }
}

const VAULT_AGAIN_MS = 300;

/**
 * The vault that is open, or would be after the unlock: `{ id, name, many }`, `many` when the user has several of their
 * own; `{}` where there is only one or the app is too old to say. Asked twice before it fails. `automatic`: as `agent`.
 */
async function openVault({ automatic = true, again = true } = {}) {
  try {
    if (await inBrowserMode()) {
      const { vaultId: id } = await local.info();
      return id ? { id: `browser ${id}` } : {};
    }
    const { vaults } = await agent('vaults.own', {}, { automatic });
    const list = Array.isArray(vaults) ? vaults : [];
    const open = list.find((v) => v?.active === true);
    return typeof open?.id === 'string' && open.id ? { id: `app ${open.id}`, name: String(open.name || '').slice(0, 120), many: list.length > 1 } : {};
  } catch (err) {
    const { code } = PassError.from(err);
    if (code === ErrorCode.NOT_SUPPORTED || code === ErrorCode.INVALID_PARAMS) return {};
    if (!again || code === ErrorCode.AGENT_UNAVAILABLE) throw err;
    await new Promise((resolve) => { setTimeout(resolve, VAULT_AGAIN_MS); });
    return openVault({ automatic, again: false });
  }
}

const openVaultId = () => openVault().then((open) => open.id || '', () => '');

/** Whether another vault is open than the one `save` was typed for. `surely`: not being able to tell is an error. */
async function inOtherVault(save, { surely = false } = {}) {
  const vault = await save.vault;
  if (!vault) return false;
  try {
    const { id } = await openVault({ automatic: !surely });
    return !!id && id !== vault;
  } catch (err) {
    if (surely) throw err;
    return false;
  }
}

let savingHeld = null;
let heldMore = false; // an unlock or a retry during that
const HELD_AGAIN_MS = 5000;

/** What is kept for this tab and site is being saved: until that is over. Others don't wait, the app may be asking. */
async function heldDone(tabId, origin) {
  if (savingHeld && held.waits(tabId, origin)) await savingHeld;
}

/**
 * After an unlock: the generated passwords kept while locked become logins; their page hears of it. An unlock is
 * noticed twice (its own answer and the agent's `lock_state`): one run at a time, then another for what came during
 * it, and everybody waits for them. Never rejects; answers with the error when there was no unlocked app.
 */
function saveHeld() {
  heldMore = true;
  savingHeld ??= (async () => {
    let err = null;
    while (heldMore) {
      heldMore = false;
      err = await writeHeld().catch(() => null);
    }
    savingHeld = null;
    return err;
  })();
  return savingHeld;
}

async function writeHeld() {
  let open;
  let unknown = null;
  for (const kept of held.all()) {
    const s = tabs.get(kept.tabId);
    // Typed over by the user, who is being asked about that password.
    if (kept.replaced && [s?.save, ...(s?.others?.values() || [])].some((x) => x?.cap === kept.replaced && !expired(x))) continue;
    // Declined a moment ago: the second notice of the same unlock doesn't ask once more.
    if (kept.failedAt && Date.now() - kept.failedAt < HELD_AGAIN_MS) continue;
    const vault = await kept.vault;
    if (!open && !unknown) {
      try { open = await openVault(); } catch (err) { unknown = PassError.from(err); }
      if (unknown && [ErrorCode.LOCKED, ErrorCode.AGENT_UNAVAILABLE].includes(unknown.code)) return unknown;
    }
    if (!held.has(kept)) continue;
    const unsure = !unknown && !vault && open.many;
    if (unknown || (unsure && !kept.used)) {
      Object.assign(kept, { failedAt: Date.now(), asked: open?.id });
      const told = await tellKept(kept, { type: 'draft.waits', ...(unknown ? { error: unknown.toJSON() } : { vault: open.name }) });
      if (unknown || told || !held.has(kept)) continue;
    }
    // Sent, or nobody is there to be asked: into the open vault, rather than lost.
    if (vault && vault !== open.id) continue; // waits for its own
    const { username, password, kind, url, guessed } = kept;
    // One whose form was sent is a login of its own: a newer one doesn't overwrite it.
    const state = kept.closed || !s || held.newerThan(kept) ? {} : s;
    let res;
    try {
      res = await writeDraft(state, { url, username, password, kind, guessed });
    } catch (err) {
      const e = PassError.from(err);
      if (e.code === ErrorCode.LOCKED || e.code === ErrorCode.AGENT_UNAVAILABLE) return e;
      kept.failedAt = Date.now();
      if (e.code !== ErrorCode.TIMEOUT) tellKept(kept, { type: 'draft.waits', error: e.toJSON() });
      continue;
    }
    if (kept.used && state.draft) state.draft.sent = true;
    // Its page went on in the meantime.
    if (kept.username && kept.username !== username && state.draft && !state.draft.named) await nameDraft(url, state.draft, kept.username);
    held.remove(kept);
    const save = [s?.save, ...(s?.others?.values() || [])].find((x) => x && !x.decided && x.generated && x.password === password && safeOrigin(x.url) === kept.origin);
    if (save) Object.assign(save, { ignoreId: res.id, inIgnored: true });
    tellKept(kept, { type: 'draft.saved', id: res.id, change: kind === 'change', ...(unsure ? { vault: open.name } : {}) });
  }
  return null;
}

/** To the document the password was generated in, or the page of the same site that followed it in its tab. False when there is none. */
async function tellKept(kept, msg) {
  if (kept.closed) return false;
  const out = { ...msg, origin: kept.origin }; // the page checks it once more
  try {
    if (kept.documentId) {
      try { await ext.tabs.sendMessage(kept.tabId, out, { documentId: kept.documentId }); return true; } catch { /* that document is gone */ }
      if (kept.frameId !== 0) return false;
    }
    const { url } = kept.frameId === 0 ? await ext.tabs.get(kept.tabId) : {};
    if (url && safeOrigin(url) !== kept.origin) return false;
    await ext.tabs.sendMessage(kept.tabId, out, { frameId: kept.frameId });
    return true;
  } catch { return false; /* the tab is gone */ }
}

async function rememberGenerated(s, url, password) {
  s.generated ??= createGeneratedPasswords();
  await s.generated.remember(safeOrigin(url), password);
}

/**
 * Saves the submit of a password Passyble generated as a new login without the banner, as mayAutoSave allows. Returns the
 * page's notice (with the `save.undo` token), or null when the banner should ask instead.
 */
async function autoSave(s, save, decided) {
  let siteLogins = null;
  if (decided?.action === 'save_new' && !save.username.trim()) {
    // A password-only form: a new login only when the site has none yet (other subdomains count).
    try {
      const res = await agent('logins.find', { url: save.url });
      if (res?.locked !== true && Array.isArray(res?.items)) {
        siteLogins = res.items.filter((it) => String(it.id) !== save.ignoreId).length;
      }
    } catch { /* unknown: ask */ }
  }
  if (!mayAutoSave(decided, { username: save.username, siteLogins }) || s.save !== save) return null;
  if (save.guessed && save.username) return null;
  const params = { url: save.url, username: save.username, password: save.password };
  if (save.canonical) params.canonical_url = save.canonical;
  let res;
  try {
    res = await addLogin(save, params);
  } catch {
    return null;
  }
  if (res?.ask) { Object.assign(decided, res.ask); return null; } // the banner asks about that login
  if (s.save === save) s.save = null; // the password leaves memory with the save
  const id = res?.id != null ? String(res.id) : null;
  if (save.ignoreId && id === save.ignoreId) keepDraft(s, save.url, save.ignoreId);
  else await dropDraft(s, save, { id, ignored: save.ignoreId });
  refreshActiveBadges();
  if (!id || (res.unchanged && id !== save.ignoreId)) return null;
  s.autoSaved = { token: crypto.randomUUID(), url: save.url, id, at: Date.now() };
  return { autosaved: 'saved', token: s.autoSaved.token, host: hostOf(save.url) };
}

const SIMILAR_LIMIT = 3;

/**
 * A login of another site was just filled into this tab: kept for the top frame's card. The agent's one-time
 * `add_url_token`, the username and the password stay here; content scripts only get the card's own token.
 */
async function offerCrossLink(sender, pending, res, url) {
  const origin = safeOrigin(url);
  if (!isWebUrl(url) || origin === 'null') return;
  const s = tabState(sender.tab.id);
  const password = typeof res.password === 'string' ? res.password : '';
  const passwords = createGeneratedPasswords();
  await passwords.remember(origin, password);
  const offer = {
    token: crypto.randomUUID(), agentToken: typeof res.add_url_token === 'string' ? res.add_url_token : '',
    id: pending.id, url, origin, host: hostOf(url).replace(/^www\./, ''),
    site: label(res.domain) || label(pending.domain), title: label(res.title) || label(pending.title),
    username: typeof res.username === 'string' ? res.username : '', password, passwords,
    lookalike: lookalikeDomain(res.lookalike) || lookalikeDomain(pending.lookalike),
    at: Date.now(), shown: false, answered: '',
  };
  s.crossOffer = offer;
  const purge = setTimeout(() => {
    forgetCrossSecrets(offer);
    if (s.crossOffer === offer) s.crossOffer = null;
  }, CROSS_OFFER_TTL_MS);
  purge?.unref?.(); // Node (tests) only
  Promise.resolve(ext.tabs.sendMessage(sender.tab.id, { type: 'cross.offer' }, { frameId: 0 })).catch(() => {});
}

function liveCrossOffer(s) {
  const offer = s?.crossOffer;
  if (!offer) return null;
  if (Date.now() - offer.at > CROSS_OFFER_TTL_MS) {
    forgetCrossSecrets(offer);
    s.crossOffer = null;
    return null;
  }
  return offer;
}

function crossOfferFor(sender, msg) {
  const offer = liveCrossOffer(tabState(sender.tab.id));
  if ((sender.frameId ?? 0) !== 0 || !offer || offer.answered || typeof msg.token !== 'string' || msg.token !== offer.token) {
    throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
  }
  return offer;
}

/** Adds the page to the cross-filled login by the agent's token, which it takes once; kept when it never got there. */
async function addPage(offer, id) {
  const token = offer.agentToken;
  if (!token) throw new PassError(ErrorCode.NOT_SUPPORTED, 'unknown method', Reason.NEEDS_UPDATE);
  offer.agentToken = '';
  let res;
  try {
    res = await callNew(() => withUnlock(() => agent('logins.add_url', { id, url: offer.url, token })));
  } catch (err) {
    if (canTryAgain(PassError.from(err)) && !offer.answered) offer.agentToken = token;
    throw err;
  }
  offer.answered = 'added';
  forgetCrossSecrets(offer);
  return res;
}

function forgetCrossSecrets(offer) {
  offer.password = '';
  offer.agentToken = '';
}

/** What the card shows (no secret). `can_add`: the agent gave a token (newer desktop apps). */
function crossInfo(offer) {
  return { token: offer.token, host: offer.host, site: offer.site, title: offer.title, username: offer.username,
    lookalike: offer.lookalike, can_add: !!offer.agentToken, can_copy: !!offer.password };
}

async function crossSubmitted(offer, save) {
  if (!(await offer.passwords.matches(safeOrigin(save.url), save.password))) return false;
  const typed = String(save.username || '').trim().toLowerCase();
  return !typed || typed === String(offer.username || '').trim().toLowerCase();
}

/** The tab's last fill if it was into this submit's origin, for a plain sign-in only; taken once. */
function takeFilled(s, save, offer) {
  const filled = liveFilled(s.filled, safeOrigin(save.url));
  if (!filled) return null;
  s.filled = null;
  if (save.kind !== 'login' || save.generated || save.ignoreId) return null;
  if (filled.cross && (!offer || offer.answered || offer.id !== filled.itemId)) return null;
  return filled;
}

/**
 * What "Update this login?" shows (never the password), or null when it would have no button. `offer`: the
 * cross card it stands in for, so one card shows, not two.
 */
async function changedCard(save, filled, changes, decided, offer) {
  // Update: only a login the user may change, and of another site only with the agent's token of that fill.
  const canUpdate = filled.canEdit && (!offer || !!offer.agentToken);
  // Save as new: never the password of a fill-only login the user didn't change.
  const canCopy = !(filled.noReveal && !changes.password);
  if (!canUpdate && !canCopy) return null;
  let title = offer?.title || filled.title || '';
  if (!title && decided?.id != null && String(decided.id) === filled.itemId) title = String(decided.title ?? '');
  if (!title) title = await loginTitle(save.url, filled.itemId);
  save.changed = { id: filled.itemId, title, username: changes.username, password: changes.password,
    canUpdate, canCopy, offer };
  if (offer) offer.shown = true;
  const lookalike = offer?.lookalike || (decided?.action === 'save_new' ? lookalikeDomain(decided?.lookalike) : '');
  return {
    token: save.token, host: hostOf(save.url).replace(/^www\./, ''), title: title.slice(0, 256),
    username: filled.username.slice(0, 512), new_username: changes.username.slice(0, 512), password_changed: changes.password,
    cross: !!offer, site: offer?.site || '', lookalike: lookalike || '',
    can_update: canUpdate, can_copy: canCopy, read_only: !filled.canEdit,
  };
}

async function loginTitle(url, id) {
  try {
    const res = await agent('logins.find', { url });
    const item = (Array.isArray(res?.items) ? res.items : []).find((it) => String(it?.id) === id);
    return typeof item?.title === 'string' ? item.title : '';
  } catch {
    return '';
  }
}

/** "Save as new login" for a username that has a login here: the usual "Update password?" banner for it, or null. */
async function updateInstead(save) {
  const decided = await saveDecision({ ...save, filledItemId: null }).catch(() => null);
  if (decided?.action !== 'update_password') return null;
  save.changed = null;
  save.token = crypto.randomUUID();
  return bannerInfo(save, decided);
}

function changedFor(sender, msg) {
  const s = tabState(sender.tab.id);
  const save = s.save;
  if ((sender.frameId ?? 0) !== 0 || !save?.changed || typeof msg.token !== 'string' || msg.token !== save.token ||
      expired(save)) {
    throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
  }
  return { s, save, changed: save.changed };
}

function sentValues(msg) {
  return msg.username !== undefined || msg.password !== undefined;
}

function checkOf(save, edited) {
  return passwordCheck({ password: edited.password ?? save.password, username: edited.username ?? save.username,
    url: save.url, id: save.id });
}

/**
 * The captured login for a request of the save banner's edit frame: only that extension page (by the URL the
 * browser reports), only as a frame inside a tab, only for the banner on screen (its one-time token).
 */
function editFrameSave(msg, sender) {
  if (typeof sender.url !== 'string' || sender.url.split(/[?#]/)[0] !== ext.runtime.getURL(SAVE_EDIT_PATH)) return null;
  if (!sender.tab || typeof sender.tab.id !== 'number' || !(Number(sender.frameId) > 0)) return null;
  const save = tabs.get(sender.tab.id)?.save;
  if (!save || !save.shown || typeof msg.token !== 'string' || msg.token !== save.token) return null;
  if (expired(save)) return null;
  return save;
}

function editedValues(msg, save) {
  const out = { changed: false };
  if (msg.username !== undefined) {
    if (typeof msg.username !== 'string' || msg.username.length > FIELD_LIMITS.username) throw badParams('Bad username');
    const username = msg.username.trim();
    if (username !== save.username) { out.username = username; out.changed = true; }
  }
  if (msg.password !== undefined && msg.password !== '') {
    if (typeof msg.password !== 'string' || msg.password.length > FIELD_LIMITS.password) throw badParams('Bad password');
    if (msg.password !== save.password) { out.password = msg.password; out.changed = true; }
  }
  return out;
}

/** The page's https canonical address of another host, or null. The agent decides itself whether it shares the page's logins. */
function canonicalOf(value, pageUrl) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const page = new URL(pageUrl);
    const canonical = new URL(value);
    if (page.protocol !== 'https:' || canonical.protocol !== 'https:') return null;
    if (canonical.hostname === page.hostname) return null;
    return canonical.origin;
  } catch {
    return null;
  }
}

function activeDraft(s, url) {
  const d = s.draft;
  if (!d) return null;
  if (Date.now() - d.at > DRAFT_TTL_MS) { s.draft = null; return null; }
  return d.origin === safeOrigin(url) ? d : null;
}

async function updateDraft(url, draft, username, password) {
  const fields = { password };
  if (username) fields.username = username;
  try {
    await agent('logins.update', { url, id: draft.id, fields });
    Object.assign(draft, { at: Date.now(), named: draft.named || !!username, hash: await passwordHash(draft.origin, password) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes the draft `save.ignoreId` as a copy of another login. Only with proof: `by.id` names a login other than it that
 * holds the password, found or saved with exactly this draft left out (`by.ignored`), and the draft holds no other one.
 */
async function dropDraft(s, save, by, password = save.password) {
  const id = save.ignoreId;
  if (!id || by?.ignored !== id || by.id == null || String(by.id) === id) return false;
  const own = s.draft?.id === id ? s.draft.hash === await passwordHash(s.draft.origin, password) : save.inIgnored === true && password === save.password;
  if (!own) return false;
  if (s.draft?.id === id) s.draft = null;
  agent('logins.delete', { url: save.url, id }).then(refreshActiveBadges, () => {});
  return true;
}

function keepDraft(s, url, id) {
  if (s.draft?.id === id) s.draft = null;
  agent('logins.update', { url, id, fields: { title: hostOf(url).replace(/^www\./, '') } }).then(refreshActiveBadges, () => {});
}

async function callNew(fn) {
  try {
    return await fn();
  } catch (err) {
    const e = PassError.from(err);
    if (e.code === ErrorCode.INVALID_PARAMS && /unknown method/i.test(e.message)) {
      throw new PassError(ErrorCode.NOT_SUPPORTED, 'unknown method', Reason.NEEDS_UPDATE);
    }
    throw e;
  }
}

/** `locked` before asking the user anything (withUnlock unlocks, then the question comes once). */
async function requireUnlocked() {
  const info = await local.info();
  if (!info.hasVault) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser yet');
  if (info.locked) throw new PassError(ErrorCode.LOCKED, 'Vault is locked');
}

async function noPasskeysInBrowser() {
  if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Passkeys need the Passyble app for now', Reason.PASSKEYS_NEED_APP);
}

/** Browser mode card fill: the popup asks first, and only that yes goes to the agent (`confirmed`). */
async function browserCardFill(params) {
  await requireUnlocked();
  let card = '';
  try {
    const found = (await agent('cards.list', { url: params.url })).items || [];
    const c = found.find((x) => x.id === params.id);
    if (c) card = [c.title, c.last4 ? `•••• ${c.last4}` : ''].filter(Boolean).join(' ');
  } catch (err) {
    if (PassError.from(err).code === ErrorCode.LOCKED) throw err; // unlock first (withUnlock)
  }
  await askUser('card', { url: params.top_url || params.url, card });
  return agent('cards.fill', params, { confirmed: true });
}

const PASSKEY_START_MS = 15_000;
let passkeyStartAt = 0;

function b64(v, name) {
  if (typeof v !== 'string' || !B64URL_RE.test(v)) throw new PassError(ErrorCode.INVALID_PARAMS, `Bad ${name}`);
  return v;
}

function credList(list) {
  return (Array.isArray(list) ? list : []).filter((c) => c && (c.type === undefined || c.type === 'public-key'))
    .map((c) => ({ id: b64(c.id, 'credential id') }));
}

/** The origin a passkey request is for, from the browser's sender info; `not_found` leaves it to the browser's WebAuthn. */
function passkeyOrigin(msg, sender) {
  const origin = senderOrigin(sender);
  let u;
  try { u = new URL(origin); } catch { throw new PassError(ErrorCode.NOT_FOUND, 'Opaque origin'); }
  const localhost = u.hostname === 'localhost' || u.hostname.endsWith('.localhost');
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && localhost))) {
    throw new PassError(ErrorCode.NOT_FOUND, 'Passkeys need a secure origin'); // native WebAuthn reports the real error
  }
  const topOrigin = safeOrigin(sender.tab?.url || origin);
  // The top frame alone misses A > B > A nesting (WebAuthn's crossOrigin is true there too): the
  // isolated world reports a cross-origin ancestor. That hint can only make this stricter.
  const crossOrigin = (sender.frameId ?? 0) !== 0 && (topOrigin !== origin || msg.crossOriginAncestor === true);
  if (crossOrigin) {
    // Cross-origin iframes need the publickey-credentials-* permissions policy, which only the
    // browser can check. Leave them to the native implementation.
    throw new PassError(ErrorCode.NOT_FOUND, 'Cross-origin frame');
  }
  return { origin, host: u.hostname };
}

async function passkeyRequest(kind, msg, sender) {
  const { origin, host } = passkeyOrigin(msg, sender);
  const crossOrigin = false; // cross-origin frames were left to the browser (passkeyOrigin)
  const o = msg.options && typeof msg.options === 'object' ? msg.options : {};
  let method;
  let params;
  if (kind === 'create') {
    const rpId = o.rp?.id || host;
    const algs = Array.isArray(o.pubKeyCredParams) && o.pubKeyCredParams.length
      ? o.pubKeyCredParams.filter((p) => p && p.type === 'public-key' && Number.isInteger(p.alg)).map((p) => ({ type: 'public-key', alg: p.alg }))
      : [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }];
    method = 'passkey.create';
    params = {
      origin,
      rp: { id: String(rpId), name: String(o.rp?.name || rpId) },
      user: { id: b64(o.user?.id, 'user.id'), name: String(o.user?.name ?? ''), displayName: String(o.user?.displayName ?? '') },
      challenge: b64(o.challenge, 'challenge'),
      pubKeyCredParams: algs,
      excludeCredentials: credList(o.excludeCredentials),
      authenticatorSelection: { userVerification: uvRequirement(o.authenticatorSelection?.userVerification) },
      crossOrigin,
    };
    addPrf(params, o);
    // Saved in the extension's own card after a real click there: no consent window. The agent checks the login belongs to the site.
    if (msg.inPage === true && msg.consent && typeof msg.consent === 'object') {
      const id = msg.consent.itemId;
      params.consent = { itemId: typeof id === 'string' && id && id.length <= 128 ? id : null };
      // The vault a new login goes to; the agent checks it.
      const v = msg.consent.vault;
      if (params.consent.itemId === null && typeof v === 'string' && v && v.length <= 128) params.consent.vault = v;
    }
  } else {
    method = 'passkey.get';
    params = {
      origin,
      rpId: String(o.rpId || host),
      challenge: b64(o.challenge, 'challenge'),
      allowCredentials: credList(o.allowCredentials),
      userVerification: uvRequirement(o.userVerification),
      crossOrigin,
    };
    addPrf(params, o);
    // Conditional mediation: the user already picked an item in the inline menu or the passkey prompt.
    if (typeof msg.id === 'string' && msg.id) {
      params.id = msg.id;
      if (msg.credentialId != null) params.credentialId = b64(msg.credentialId, 'credential id');
    }
  }
  // Locked: the unlock prompt only for a ceremony the user started. A page asking as it loads gets `locked`
  // and the browser's own WebAuthn takes over. An in-page choice unlocks in the page unless the app can't.
  const prompt = msg.userActivated !== true ? false : msg.inPage === true ? async () => !(await unlocksInPage()) : true;
  return withUnlock(() => agent(method, params), { prompt, forItem: params.id ?? null });
}

function addPrf(params, o) {
  const prf = o.extensions && typeof o.extensions === 'object' ? o.extensions.prf : undefined;
  if (prf && typeof prf === 'object' && !Array.isArray(prf)) params.extensions = { prf };
}

function uvRequirement(value) {
  return ['required', 'preferred', 'discouraged'].includes(value) ? value : 'preferred';
}

async function tabUrl(tabId) {
  const tab = await ext.tabs.get(Number(tabId));
  return tab.url || '';
}

/** The first website typed in the popup's editor (`github.com` is https, as the agent reads it). */
function typedWebsite(urls) {
  for (const entry of Array.isArray(urls) ? urls : []) {
    const text = typeof entry === 'string' ? entry.trim() : '';
    if (!text || text.length > MAX_URL) continue;
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    if (isWebUrl(url) && hostOf(url)) return url;
  }
  return '';
}

/** What a new login of the popup is for: the tab's website, on a tab that is none the one typed. Never made up. */
async function newLoginUrl(msg, urls) {
  const url = await tabUrl(msg.tabId);
  if (isWebUrl(url)) return url;
  const typed = typedWebsite(urls);
  if (!typed) throw new PassError(ErrorCode.INVALID_PARAMS, 'A new login needs a website', Reason.WEBSITE_NEEDED);
  return typed;
}

const pageHandlers = {
  async 'popup.status'() {
    return agent('status');
  },

  /** `again`: the lists only, for a popup that is open already; what is said to a popup once stays for the next one. */
  async 'popup.state'(msg) {
    const again = msg.again === true;
    const url = await tabUrl(msg.tabId);
    // Read-only (forced update): search and copy only, nothing filled, edited or saved.
    const extensionBlocked = await versionCheck.blocked();
    // A new tab, a browser page or a file: the whole popup without a site (`no_site`): nothing to fill, scan or match.
    const page = isWebUrl(url) ? { url, supported: true } : { url, supported: false, no_site: true };
    const status = await agent('status');
    const features = Array.isArray(status.features) ? status.features : [];
    const readOnly = extensionBlocked ? 'extension' : status.update_required === true ? 'app' : null;
    const unlock = { can_unlock_inline: features.includes('unlock.inline'), unlock_hello: false, unlock_hello_auto: false,
      unlock_hello_pending: false, ask_unlock: false };
    if (status.ui_stuck === true) unlock.ui_stuck = true;
    else if (status.locked && unlock.can_unlock_inline) {
      try { unlock.unlock_hello = (await agent('unlock.options'))?.hello === true; } catch { /* password only */ }
      unlock.unlock_hello_auto = unlock.unlock_hello && helloAutoAllowed();
      unlock.unlock_hello_pending = !!helloPending;
    }
    if (!again && unlockAsk && unlockAsk.tabId === Number(msg.tabId) && Date.now() - unlockAsk.at < UNLOCK_ASK_TTL_MS) {
      unlock.ask_unlock = !!status.locked;
    }
    if (!again) unlockAsk = null;
    const search = !again && popupSearch && popupSearch.tabId === Number(msg.tabId) && Date.now() - popupSearch.at < POPUP_SEARCH_TTL_MS
      ? popupSearch.query : '';
    if (!again) popupSearch = null;
    const action = readOnly || again ? null : commands.takePopupAction(msg.tabId);
    const quickAction = action ? { quick_action: action } : {};
    // Soft-locked: the agent still lists the logins (no secrets); filling or copying a secret unlocks first.
    const readOnlyFields = readOnly ? { read_only: readOnly } : {};
    const quick = readOnly ? {} : { can_edit: features.includes('edit'), can_notes: features.includes('notes.create') };
    if (status.locked && !status.soft_locked) return { ...page, locked: true, ...readOnlyFields, ...quick, ...unlock, ...quickAction };
    if (readOnly) {
      return { ...page, locked: !!status.locked, soft_locked: !!status.locked, items: [], pending_otp: null, read_only: readOnly,
        can_edit: false, can_icons: features.includes('icons.get'), can_search: features.includes('logins.search'), ...unlock };
    }
    let found = { items: [] };
    try {
      if (page.supported) found = await agent('logins.find', { url });
    } catch (err) {
      if (PassError.from(err).code === ErrorCode.LOCKED) return { ...page, locked: true, ...quick, ...unlock, ...quickAction };
      throw err;
    }
    let similar = null;
    if (page.supported && !(found.items || []).length && features.includes('logins.similar')) {
      try {
        const res = await agent('logins.similar', { url, limit: SIMILAR_LIMIT });
        similar = { items: (Array.isArray(res?.items) ? res.items : []).filter((it) => it && !it.lookalike).slice(0, SIMILAR_LIMIT),
          vaults: Array.isArray(res?.vaults) ? res.vaults : [] };
      } catch { /* none */ }
    }
    return { ...page, locked: !!status.locked, soft_locked: !!status.locked, items: found.items || [], pending_otp: found.pending_otp || null,
      // A login can be added there too, for the website typed.
      ...(!page.supported && features.includes('edit') ? { can_add: true } : {}),
      ...(similar ? { similar } : {}), ...(search ? { search } : {}),
      vaults: Array.isArray(found.vaults) ? found.vaults : [], can_vaults: features.includes('vaults'),
      can_pins: features.includes('vaults.pins'), can_move: features.includes('items.move'),
      can_edit: features.includes('edit'), can_scan: features.includes('totp.from_image'), can_notes: features.includes('notes.create'),
      can_url_rules: features.includes('url_rules'), can_sites: features.includes('sites.suggest'), can_icons: features.includes('icons.get'), can_search: features.includes('logins.search'),
      can_cards: listsForms(features, url, 'cards'), can_identities: listsForms(features, url, 'identities'),
      ...(isSecureFormUrl(url) ? {} : { forms_copy_only: true }),
      can_favorites: features.includes('items.favorite'), can_note_list: features.includes('notes.list'),
      // The app opens any item, or its form for a new one, from here (never in browser mode: there is no app).
      ...(features.includes('app.show_item.any') ? { can_show_items: true } : {}), ...(features.includes('app.new_item') ? { can_new_item: true } : {}),
      can_typed: features.includes('items.typed'), can_attachments: features.includes('attachments'),
      can_generate_username: features.includes('generate.username'), can_generate_email: features.includes('generate.email'), ...unlock, ...quickAction };
  },

  async 'popup.forms'(msg) {
    const url = await tabUrl(msg.tabId);
    const features = await agentFeatures();
    const support = { cards: listsForms(features, url, 'cards'), identities: listsForms(features, url, 'identities') };
    if (!isSecureFormUrl(url)) {
      if (!support.cards && !support.identities) return { cards: [], identities: [], locked: false };
      const all = await formsWithoutPage();
      return { ...all, cards: support.cards ? all.cards : [], identities: support.identities ? all.identities : [] };
    }
    const list = async (on, method) => (on ? callNew(() => agent(method, { url })) : { items: [], locked: false });
    const [cards, identities] = await Promise.all([list(support.cards, 'cards.list'), list(support.identities, 'identities.list')]);
    return { cards: cards.items || [], identities: identities.items || [], locked: !!(cards.locked || identities.locked) };
  },

  /**
   * Copies a card's number or security code (`cards.fill` with `purpose: "copy"`). A desktop app that copies it
   * itself answers `{ copied: true }`; from an older one only the requested value goes to the popup.
   */
  async 'popup.card-copy'(msg, sender) {
    if (!['number', 'security_code'].includes(msg.field)) throw badParams('Bad field');
    const url = await formCopyPage(msg.tabId);
    const [method, params] = url
      ? ['cards.fill', { url, id: itemId(msg.id), purpose: 'copy', field: msg.field }]
      : ['items.reveal', { id: itemId(msg.id), field: `card.${msg.field}`, copy: true }];
    // The vault in this browser: the pick in the popup is the user's yes (`confirmed`).
    const confirmed = await inBrowserMode();
    const notice = COPY_NOTICE[msg.field];
    const cardValue = (r) => String((msg.field === 'number' ? r?.number : r?.security_code) || '');
    const res = await copyWithFeedback(msg, sender,
      () => callNew(() => withUnlock(() => agent(method, params, { confirmed }), promptFor(msg))).catch((err) => {
        // `items.reveal` on a card without a number or code.
        if (method === 'items.reveal' && PassError.from(err).code === ErrorCode.NOT_FOUND) return {};
        throw err;
      }),
      { done: (r) => (r?.copied === true ? t(notice.done) : cardValue(r) ? '' : t(notice.notDone)), notDone: t(notice.notDone) });
    if (res?.copied === true) return { copied: true };
    const value = cardValue(res);
    copyForClosedPopup(msg, sender, value, { secret: true, done: t(notice.done) }).catch(() => {});
    return { value };
  },

  /** Every typed item (SSH keys, bank accounts, Wi-Fi networks...) for the popup's lists (`items.list`), never a secret. */
  async 'popup.items'() {
    return callNew(() => agent('items.list', { kinds: TYPED_KINDS, limit: TYPED_LIMIT }));
  },

  /** A typed item for the detail view (`items.get`): its secret fields come without their values. */
  /** When an item changed last (`{ updated_at }`), or `not_found`: whether the one open in the popup is still the same. */
  async 'popup.item-version'(msg) {
    return callNew(() => agent('items.version', { id: itemId(msg.id) }));
  },

  async 'popup.item-get'(msg) {
    return callNew(() => withUnlock(() => agent('items.get', { id: itemId(msg.id) }), promptFor(msg)));
  },

  /** One field's value (`items.reveal`), or with `copy` copied by the app (or this browser's vault) and cleared after 45 s. */
  async 'popup.item-reveal'(msg, sender) {
    const params = { id: itemId(msg.id), field: fieldName(msg.field), ...(msg.copy === true ? { copy: true } : {}) };
    const run = () => callNew(() => withUnlock(() => agent('items.reveal', params), promptFor(msg)));
    if (msg.copy !== true) return run();
    const name = label(msg.label);
    return copyWithFeedback(msg, sender, run, { done: (r) => (r?.copied === true && name ? t('typedCopiedClears', name) : ''),
      notDone: t('popupCopyFailed') });
  },

  /** The files attached to an item (`attachments.list`; the app asks the user first). Only the Passyble app, never this browser's vault. */
  async 'popup.attachments'(msg) {
    await requireAttachments();
    const res = await callNew(() => withUnlock(() => agent('attachments.list', { item: itemId(msg.id) }), promptFor(msg)));
    const files = (Array.isArray(res?.attachments) ? res.attachments : []).filter((f) => f && typeof f.id === 'string' && f.id && f.id.length <= 128)
      .map((f) => ({ id: f.id, name: String(f.name ?? '').slice(0, 255), mime: String(f.mime ?? '').slice(0, 128),
        size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0, created: Number(f.created) || 0 }));
    return { item: String(res?.item ?? msg.id), title: String(res?.title ?? ''), attachments: files };
  },

  /** One chunk of an attached file (`attachments.read`). The bytes pass through; nothing is kept in the background. */
  async 'popup.attachment-read'(msg) {
    await requireAttachments();
    const offset = msg.offset === undefined ? 0 : msg.offset;
    const length = msg.length === undefined ? 524288 : msg.length;
    if (!Number.isInteger(offset) || offset < 0 || offset > 64 * 1024 * 1024) throw badParams('Bad offset');
    if (!Number.isInteger(length) || length < 1 || length > 524288) throw badParams('Bad length');
    const params = { item: itemId(msg.id), id: itemId(msg.file), offset, length };
    return callNew(() => withUnlock(() => agent('attachments.read', params), promptFor(msg)));
  },

  /** A Wi-Fi network's QR code (`WIFI:` text, the password included) as one SVG path. Asked for with a click only. */
  async 'popup.wifi-qr'(msg) {
    const id = itemId(msg.id);
    const item = await callNew(() => withUnlock(() => agent('items.get', { id }), promptFor(msg)));
    if (item?.kind !== 'wifi') throw badParams('Not a Wi-Fi network');
    const field = (name) => (Array.isArray(item.fields) ? item.fields : []).find((f) => f?.name === name);
    const ssid = String(field('wifi.ssid')?.value || '');
    if (!ssid) throw new PassError(ErrorCode.NOT_FOUND, 'This network has no name');
    let password = '';
    if (field('password')) password = String((await agent('items.reveal', { id, field: 'password' }))?.value || '');
    const { glue } = await loadWasm((p) => ext.runtime.getURL(p));
    if (typeof glue.wifiQrPayload !== 'function' || typeof glue.qrSvgPath !== 'function') {
      throw new PassError(ErrorCode.NOT_SUPPORTED, 'This build cannot draw QR codes');
    }
    const payload = String(glue.wifiQrPayload(ssid, password, String(field('wifi.security')?.value || ''), field('wifi.hidden')?.value === 'true'));
    const out = JSON.parse(glue.qrSvgPath(payload));
    if (!out?.result) throw new PassError(ErrorCode.INTERNAL, 'No QR code');
    return { ssid, size: Number(out.result.size) || 0, path: String(out.result.path || '') };
  },

  /** The vault in this browser: a typed item whole for its editor (secrets included). */
  async 'popup.typed-get'(msg) {
    await requireBrowserMode();
    const id = itemId(msg.id);
    return withUnlock(() => withGrant((grant) => local.typedItem(id, grant)), promptFor(msg));
  },

  /** The vault in this browser: adds or changes a typed item. Its kind never changes. */
  async 'popup.typed-save'(msg) {
    await requireBrowserMode();
    const edit = typedEditParam(msg.edit);
    const res = await withUnlock(() => withGrant((grant) => local.typedSave(edit, grant)), promptFor(msg));
    return { id: res?.id, kind: res?.kind, title: res?.title };
  },

  /** The vault in this browser: moves a typed item to the trash. */
  async 'popup.typed-delete'(msg) {
    await requireBrowserMode();
    const id = itemId(msg.id);
    return withUnlock(() => withGrant((grant) => local.typedDelete(id, grant)), promptFor(msg));
  },

  /** Secure note titles for the popup (`notes.list`), never a note's text. */
  async 'popup.notes'() {
    return callNew(() => agent('notes.list', { limit: NOTES_LIMIT }));
  },

  /** A secure note's text for the viewer (`notes.get`), or with `copy` copied by the desktop app so the text stays out of the browser. */
  async 'popup.note-get'(msg, sender) {
    const params = { id: itemId(msg.id), ...(msg.copy === true ? { copy: true } : {}) };
    const run = () => callNew(() => withUnlock(() => agent('notes.get', params), promptFor(msg)));
    if (msg.copy !== true) return run();
    return copyWithFeedback(msg, sender, run, { done: (r) => t(r?.copied === true ? 'popupCopiedNoteClears' : 'popupNoteEmpty'),
      notDone: t('popupCopyFailed') });
  },

  async 'popup.identity-copy'(msg, sender) {
    const done = { full_name: 'popupCopiedName', email: 'popupCopiedEmail', phone: 'popupCopiedPhone', address: 'popupCopiedAddress' }[msg.field];
    if (typeof msg.field !== 'string' || !done) throw badParams('Bad field');
    const value = await copyWithFeedback(msg, sender, () => identityValue(msg), { done: () => '', notDone: t('popupCopyFailed') });
    copyForClosedPopup(msg, sender, value, { secret: false, done: t(done) }).catch(() => {});
    return { value };
  },

  /** Search box: the whole vault (`logins.search`, at least 2 characters). Never returns a secret. */
  async 'popup.search'(msg) {
    const query = typeof msg.query === 'string' ? msg.query.trim() : '';
    if (query.length < 2 || query.length > 128) throw badParams('Search for 2 to 128 characters');
    // `again`: an open popup's own refresh, which must not keep the vault unlocked.
    const params = { query, limit: SEARCH_LIMIT, ...(msg.again === true ? { background: true } : {}) };
    const url = msg.tabId !== undefined ? await tabUrl(msg.tabId).catch(() => '') : '';
    if (isWebUrl(url)) params.url = url;
    return callNew(() => agent('logins.search', params));
  },

  /**
   * An unverified (quarantined) copy from the search: the Passyble app shows it for review (`app.show_item`; a
   * search hit needs no page). The vault in this browser reviews it in the popup instead (popup.quarantine).
   */
  async 'popup.review-item'(msg) {
    if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The popup reviews this copy');
    const url = msg.tabId !== undefined ? await tabUrl(msg.tabId).catch(() => '') : '';
    return editCall('app.show_item', { url: isWebUrl(url) ? url : '', id: itemId(msg.id) }, promptFor(msg));
  },

  /** The vault in this browser: an unverified copy as the review shows it (no secret) and the version to keep. */
  async 'popup.quarantine'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The Passyble app reviews this copy');
    return local.quarantine(itemId(msg.id));
  },

  /** Keeps the copy as it was shown: `{ kept: false, changed: true }` when it changed since. */
  async 'popup.quarantine-keep'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The Passyble app reviews this copy');
    if (typeof msg.version !== 'string' || !msg.version || msg.version.length > 128) throw badParams('Bad version');
    const res = await local.keepQuarantined(itemId(msg.id), msg.version);
    if (res?.kept) refreshActiveBadges();
    return res;
  },

  /** Moves the copy to the trash (the normal delete). */
  async 'popup.quarantine-delete'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The Passyble app reviews this copy');
    const id = itemId(msg.id);
    return withUnlock(() => withGrant((grant) => local.deleteQuarantined(id, grant)), promptFor(msg));
  },

  /**
   * The desktop app copies the value itself (out of clipboard history; it never comes to the browser). `own`: the
   * tab's own login, counted as a fill. A `lookalike` result's secret is copied only after the user says yes.
   */
  async 'popup.copy-item'(msg, sender) {
    if (!['username', 'password', 'totp'].includes(msg.field)) throw badParams('Bad field');
    const id = itemId(msg.id);
    const params = { id, field: msg.field };
    const url = msg.tabId !== undefined ? await tabUrl(msg.tabId).catch(() => '') : '';
    if (isWebUrl(url)) params.url = url;
    const own = msg.own === true && !!params.url;
    const lookalike = lookalikeDomain(msg.lookalike);
    if (lookalike && !own && msg.field !== 'username' && params.url) {
      await askUser('lookalike', { url: params.url, lookalike, title: typeof msg.title === 'string' ? msg.title : '' });
    }
    const notice = COPY_NOTICE[msg.field];
    const res = await copyWithFeedback(msg, sender,
      () => callNew(() => withUnlock(() => agent('logins.copy', params), own ? { ...promptFor(msg), forItem: id } : promptFor(msg))),
      { done: () => t(notice.done), notDone: t(notice.notDone) });
    if (own && msg.field === 'password') recordFill(Number(msg.tabId), id);
    return res;
  },

  /** The frame with the login form asks the agent itself (`logins.fill_cross`, with its own URL). */
  async 'popup.fill-cross'(msg) {
    const tabId = Number(msg.tabId);
    requireWebUrl(await tabUrl(tabId));
    tabState(tabId).crossFill = { id: itemId(msg.id), at: Date.now(), title: label(msg.title), domain: label(msg.domain),
      lookalike: lookalikeDomain(msg.lookalike) };
    return sendToFillFrame(tabId, { type: 'cmd.fill-cross', id: String(msg.id) });
  },

  async 'popup.find'(msg) {
    return agent('logins.find', { url: requireWebUrl(msg.url) });
  },

  /** Website icons from the desktop app's cache, only for logins of the tab's page or a lookup; nothing is fetched here. */
  async 'popup.icons'(msg) {
    if (Array.isArray(msg.ids)) {
      // Search results: the agent answers only for logins its last searches returned.
      const ids = msg.ids.slice(0, SEARCH_LIMIT).map((id) => itemId(id));
      return agent('icons.get', { ids });
    }
    const url = requireWebUrl(msg.url ? msg.url : await tabUrl(msg.tabId));
    return agent('icons.get', { url });
  },

  async 'popup.fill'(msg) {
    const tabId = Number(msg.tabId);
    return sendToFillFrame(tabId, { type: 'cmd.fill-item', id: String(msg.id) });
  },

  async 'popup.copy'(msg, sender) {
    const url = requireWebUrl(msg.url ? msg.url : await tabUrl(msg.tabId));
    // The popup copies the value itself, so for a popup the prompt closed the notice is "not copied".
    const notDone = t(COPY_NOTICE[msg.field === 'username' ? 'username' : 'password'].notDone);
    const res = await copyWithFeedback(msg, sender,
      () => withUnlock(() => agent('logins.fill', { url, id: String(msg.id) }), { ...promptFor(msg), forItem: String(msg.id) }),
      { done: () => notDone, notDone });
    // A fill-only login's password is for the page only, never the clipboard, whatever asks.
    if (msg.field !== 'username' && res?.vault?.can_reveal === false) {
      throw new PassError(ErrorCode.FILL_ONLY, 'This login can be filled but not shown or copied');
    }
    if (!msg.url) recordFill(Number(msg.tabId), String(msg.id));
    return { value: msg.field === 'username' ? res.username : res.password };
  },

  async 'popup.totp'(msg) {
    const url = requireWebUrl(msg.url ? msg.url : await tabUrl(msg.tabId));
    const params = { url };
    if (msg.id) params.id = String(msg.id);
    return withUnlock(() => agent('totp.get', params), { ...promptFor(msg), forItem: params.id });
  },

  /** The desktop app's own unlock prompt. It takes the focus, so the fill or copy the popup was unlocking for (`then`) is finished here. */
  async 'popup.unlock'(msg, sender) {
    const res = await agent('unlock').catch((err) => { unlockNotDone(msg, sender, err); throw err; });
    refreshActiveBadges();
    return finishAfterUnlock(msg, sender, res);
  },

  /** Locks the vault; extension pages only, no content script can reach it. */
  async 'popup.lock'() {
    if (!(await inBrowserMode())) heldMove.release().catch(() => {});
    const res = await callNew(() => agent('lock'));
    broadcastToActiveTabs({ type: 'lock_state', locked: true });
    refreshActiveBadges();
    return res;
  },

  async 'popup.unlock-options'() {
    return unlockOptions();
  },

  /** The popup's unlock form and the in-page menu's master password frame; the password goes to the agent once and is not kept. */
  async 'popup.unlock-password'(msg, sender) {
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (!password || password.length > MAX_MASTER_PASSWORD) throw new PassError(ErrorCode.INVALID_PARAMS, 'No master password');
    const forItem = unlockForPage(msg, sender);
    if (await inBrowserMode()) {
      if (await linkedBrowserVault()) {
        const { grant } = await accountKeys.unlockVault(accountPasswordParams(msg));
        unlockGrant = forItem && grant ? { grant, id: forItem, at: Date.now() } : null;
        return { locked: false };
      }
      // The browser vault: its grant makes this unlock the check of the one login it was for.
      const { grant } = await local.unlock(password);
      unlockGrant = forItem && grant ? { grant, id: forItem, at: Date.now() } : null;
      await recordMasterTip(password);
      return { locked: false };
    }
    const res = await unlockCall('unlock.password', { password, ...forParams(forItem) });
    unlockedHere();
    return res;
  },

  /** Windows Hello takes the focus, which closes the popup: the fill or copy it was unlocking for (`then`) is finished here. */
  async 'popup.unlock-hello'(msg, sender) {
    const res = await helloUnlock(msg.then?.fill?.id ?? unlockForPage(msg, sender))
      .catch((err) => { unlockNotDone(msg, sender, err); throw err; });
    return finishAfterUnlock(msg, sender, res);
  },

  async 'popup.unlock-cancel'() {
    return helloCancel();
  },

  async 'popup.generate'(msg) {
    return contentHandlers.generate(msg);
  },

  // The extension never sees the alias tokens or the user's addresses, only the generated value.

  async 'popup.generate-username'() {
    return callNew(() => agent('generate.username', {}));
  },

  async 'popup.generate-options'() {
    return callNew(() => agent('generate.options', {}));
  },

  /** `kind`: plus | catch_all | alias; `service`: an alias service id; `website`: the user ticked it. */
  async 'popup.generate-email'(msg) {
    if (!['plus', 'catch_all', 'alias'].includes(msg.kind)) throw new PassError(ErrorCode.INVALID_PARAMS, 'unknown kind', Reason.BAD_REQUEST);
    const url = requireWebUrl(await tabUrl(msg.tabId));
    const params = { kind: msg.kind, url };
    if (msg.website === true) params.website = true;
    if (msg.kind === 'alias' && typeof msg.service === 'string' && /^[a-z0-9_-]{1,64}$/.test(msg.service)) params.service = msg.service;
    return callNew(() => withUnlock(() => agent('generate.email', params), promptFor(msg)));
  },

  async 'clipboard.copied'(msg) {
    if (msg.generated === true) {
      await copied.remember(COPIED, msg.value);
      noteGenerated(msg.value, await namedTab(msg.tabId)).catch(() => {});
    }
    return clipboardCopied(msg);
  },

  /**
   * The edit frame's starting values. The captured password only when the tab's page has the origin it was
   * typed into (by the tab URL the browser reports); otherwise the field starts empty.
   */
  async 'save.edit-get'(msg, sender) {
    const save = editFrameSave(msg, sender);
    if (!save) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    save.edits = null;
    const out = { username: save.username, check: save.check ?? null };
    // Never the password of a fill-only login (filled just before): the field starts empty, "keep it".
    if (!save.noReveal && isWebUrl(sender.tab.url) && safeOrigin(sender.tab.url) === safeOrigin(save.url)) out.password = save.password;
    return out;
  },

  async 'save.edit-set'(msg, sender) {
    const save = editFrameSave(msg, sender);
    if (!save) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to save', Reason.NOTHING_TO_SAVE);
    const edited = editedValues({ username: msg.username ?? '', password: msg.password ?? '' }, save);
    save.edits = edited;
    return { check: await checkOf(save, edited) };
  },

  // Login editor: the page is always the tab's URL from tabs.get, and the agent rechecks that the login
  // belongs to it. Nothing passing through here is stored.

  async 'popup.edit-get'(msg) {
    const url = requireWebUrl(await tabUrl(msg.tabId));
    return editCall('logins.get_for_edit', { url, id: itemId(msg.id) }, promptFor(msg));
  },

  async 'popup.edit-save'(msg) {
    const fields = editFields(msg.fields);
    const url = msg.id ? requireWebUrl(await tabUrl(msg.tabId)) : await newLoginUrl(msg, fields.urls);
    const createParams = { url, fields };
    if (typeof msg.vault === 'string' && msg.vault && msg.vault.length <= 128) createParams.vault = msg.vault;
    const res = msg.id
      ? await editCall('logins.update', { url, id: itemId(msg.id), fields }, promptFor(msg))
      : await editCall('logins.create', createParams, promptFor(msg));
    vaultChanged();
    return res;
  },

  async 'popup.rule-hint'(msg) {
    const url = typeof msg.url === 'string' ? msg.url.trim() : '';
    if (!url || url.length > MAX_URL) throw badParams('Bad website');
    return callNew(() => agent('sites.rule_hint', { url }));
  },

  async 'popup.site-suggest'(msg) {
    const query = typeof msg.query === 'string' ? msg.query.trim() : '';
    if (!query || query.length > MAX_SITE_QUERY) throw badParams('Bad query');
    return callNew(() => agent('sites.suggest', { query, limit: SITE_SUGGESTIONS }));
  },

  async 'popup.site-name'(msg) {
    const url = typeof msg.url === 'string' ? msg.url.trim() : '';
    if (!url || url.length > MAX_URL) throw badParams('Bad website');
    return callNew(() => agent('sites.name_for', { url }));
  },

  async 'popup.edit-move'(msg) {
    requireWebUrl(await tabUrl(msg.tabId));
    const res = await editCall('items.move', { id: itemId(msg.id), vault: vaultId(msg.vault) }, promptFor(msg));
    vaultChanged();
    return res;
  },

  async 'popup.edit-delete'(msg) {
    const url = requireWebUrl(await tabUrl(msg.tabId));
    const res = await editCall('logins.delete', { url, id: itemId(msg.id) }, promptFor(msg));
    vaultChanged();
    return res;
  },

  async 'popup.edit-restore'(msg) {
    const url = requireWebUrl(await tabUrl(msg.tabId));
    const res = await editCall('logins.restore', { url, id: itemId(msg.id) }, promptFor(msg));
    vaultChanged();
    return res;
  },

  /** Reads a 2FA secret typed in the editor; saves nothing. */
  async 'popup.totp-check'(msg) {
    const url = await newLoginUrl(msg, [msg.website]);
    return editCall('totp.set', { url, totp: totpParam(msg.totp, false) }, promptFor(msg));
  },

  /** "Scan QR on this page": a screenshot of the visible tab goes to the agent, which reads the QR code. */
  async 'popup.totp-scan'(msg) {
    const { url, image } = await captureTab(msg.tabId);
    return editCall('totp.from_image', { url, image }, promptFor(msg));
  },

  /** A 2FA link the popup decoded from a QR code (the screenshot never comes here) goes to a login of the tab's site. */
  async 'popup.totp-attach'(msg) {
    const url = requireWebUrl(await tabUrl(msg.tabId));
    const res = await editCall('totp.set', { url, id: itemId(msg.id), totp: totpParam(msg.totp, false) }, promptFor(msg));
    vaultChanged();
    return res;
  },

  async 'popup.quick-later'(msg) {
    commands.popupActionLater(msg.tabId, msg.action);
    return {};
  },

  async 'popup.note-create'(msg) {
    const res = await editCall('notes.create', { fields: noteFields(msg.fields) }, promptFor(msg));
    return { id: res?.id, title: res?.title };
  },

  async 'popup.generate-copy'(msg) {
    await copied.remember(COPIED, msg.password);
    return contentHandlers['generate.copy'](msg, { tab: await namedTab(msg.tabId) });
  },

  /** The popup's generator hands its password to a new login. */
  async 'popup.generate-used'(msg) {
    await noteGenerated(msg.password, await namedTab(msg.tabId));
    return {};
  },

  async 'popup.password-check'(msg) {
    const url = await tabUrl(msg.tabId).catch(() => '');
    return passwordCheck({ password: msg.password, username: msg.username, url, title: msg.title,
      id: typeof msg.id === 'string' ? msg.id : null });
  },

  async 'popup.vaults'() {
    if (await inBrowserMode()) return null;
    const status = await agent('status');
    const features = Array.isArray(status.features) ? status.features : [];
    if (!features.includes('vaults')) return null;
    return agent('vaults.list').catch(() => null);
  },

  async 'popup.pins'() {
    return callNew(() => agent('vaults.pins'));
  },

  /** Saves the pinned vaults in order. Browser mode passes `known` (shared vaults opened beside the agent's own) so their pins stay. */
  async 'popup.set-pins'(msg) {
    const ids = (list) => {
      if (!Array.isArray(list) || list.length > MAX_PIN_IDS) throw badParams('Bad vault ids');
      return list.map(vaultId);
    };
    const params = { ids: ids(msg.ids) };
    const known = msg.known === undefined ? null : ids(msg.known);
    if (known && await inBrowserMode()) params.known = known;
    return callNew(() => agent('vaults.set_pins', params));
  },

  async 'popup.own-vaults'() {
    if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'One vault in this browser');
    return callNew(() => agent('vaults.own'));
  },

  async 'popup.switch-vault'(msg) {
    if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'One vault in this browser');
    const res = await callNew(() => agent('vaults.switch', { id: vaultId(msg.id) }));
    if (res?.switching === true) await forgetUnsaved({ switched: true });
    return res;
  },

  async 'support.open'(msg, sender) {
    const used = await openSupport({
      browserMode: await inBrowserMode(),
      getStatus: () => agent('status'),
      getBase: () => account.base(),
      navigate: async (url) => {
        let tabId = sender?.tab?.id;
        if (typeof tabId !== 'number') [{ id: tabId } = {}] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
        if (typeof tabId !== 'number') throw new Error('no tab');
        await ext.tabs.update(tabId, { url });
      },
      openWeb: (url) => ext.tabs.create({ url }),
    });
    return { via: used.via };
  },

  async 'popup.show-teams'(msg) {
    const section = ['shared', 'invites', 'confirm', 'members', 'notices'].includes(msg.section) ? msg.section : '';
    return agent('app.show_teams', section ? { section } : {});
  },

  async 'popup.show-item'(msg) {
    // A card, note, address or other item belongs to no page, nor does a login found from a tab that is no website.
    const url = msg.any === true ? '' : await tabUrl(msg.tabId);
    return editCall('app.show_item', { url: isWebUrl(url) ? url : '', id: itemId(msg.id) }, promptFor(msg));
  },

  /** "New item in Passyble": the app opens its form for a new item in its own window. */
  async 'popup.new-item'(msg) {
    return editCall('app.new_item', {}, promptFor(msg));
  },

  /**
   * The native host starts the desktop app only when it is spawned and finds no agent, so this closes the
   * port and asks again; the fresh host waits up to ~15 s for Passyble.
   */
  async 'popup.start'() {
    client.disconnect();
    unavailableUntil = 0;
    const status = await agent('status');
    refreshActiveBadges();
    return status;
  },

  /**
   * Hands a `pass+server://` link or a server address to the desktop app (`server.pair`), checked here first
   * so bad input never leaves the browser. A link's token passes through once, never logged or stored.
   */
  async 'popup.server-pair'(msg) {
    if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Passyble Server sync for the vault in this browser comes later');
    const text = typeof msg.link === 'string' ? msg.link.trim() : '';
    const address = !!text && !/^pass\+server:/i.test(text);
    let info;
    let link;
    if (address) {
      info = normalizeServerAddress(text); // throws invalid_params
      link = info.url;
    } else {
      info = parsePairingLink(text); // throws invalid_params
      link = text;
    }
    let res;
    try {
      res = await agent('server.pair', { link });
    } catch (err) {
      const e = PassError.from(err);
      // An older desktop app answers "unknown method server.pair".
      if (e.code === ErrorCode.INVALID_PARAMS && /unknown method/i.test(e.message)) {
        throw new PassError(ErrorCode.NOT_SUPPORTED, 'This Passyble desktop app is too old to add a Passyble Server', Reason.NEEDS_UPDATE);
      }
      throw e;
    }
    if (address) {
      return { shown: res?.shown !== false, host: String(res?.host || info.host), user: null, sign_in: true, address: true };
    }
    return { shown: res?.shown !== false, host: String(res?.host || info.host), user: String(res?.user || info.username),
      sign_in: info.kind === 'invite' };
  },
};

const popupStateCore = pageHandlers['popup.state'];

pageHandlers['popup.state'] = async function popupState(msg, sender) {
  account.syncWithApp().catch(() => {});
  if (!(await inBrowserMode())) {
    const core = await popupStateCore(msg, sender);
    const offer = await moveOffer().catch(() => null);
    return offer && core && typeof core === 'object' ? { ...core, move_offer: offer } : core;
  }
  const url = await tabUrl(msg.tabId).catch(() => '');
  const { broken } = await local.info();
  if (broken) return { url, supported: isWebUrl(url), locked: true, no_vault: true, broken, browser: true };
  const status = await agent('status');
  if (status.vault === false) return { url, supported: isWebUrl(url), locked: true, no_vault: true, browser: true };
  const opened = !!pendingAsk && !!unlockAsk && unlockAsk.tabId === Number(msg.tabId) && Date.now() - unlockAsk.at < UNLOCK_ASK_TTL_MS;
  const core = await popupStateCore(msg, sender);
  const extras = await browserPopupExtras();
  if (extras.ask && pendingAsk) pendingAsk.shown = true;
  return { ...core, ...extras, ask_opened: opened && !!extras.ask };
};

/** `direct`: one click moves everything, no password (the vault in this browser is still unlocked). */
async function moveOffer() {
  if (!browserVaultSupported()) return null;
  const rec = await storedBrowserVault();
  const move = rec ? await moveRecord(rec.id) : null;
  if (!moveOfferDue(move, { mode: await getVaultMode(), hasVault: !!rec })) return null;
  return { count: move.count, direct: await heldMove.unlocked().catch(() => false) };
}

Object.assign(pageHandlers, {
  async 'update.state'() {
    const gate = await versionCheck.state();
    const dismissed = await versionCheck.dismissed();
    return {
      required: gate.required === true,
      recommended: gate.recommended === true && !!gate.recommendedVersion && dismissed !== gate.recommendedVersion,
      minimum: gate.minimum ?? null,
      recommended_version: gate.recommendedVersion ?? null,
      message: typeof gate.message === 'string' ? gate.message : '',
      version: ownVersion(ext),
    };
  },

  async 'update.dismiss'() {
    const gate = await versionCheck.state();
    if (gate.recommendedVersion) await versionCheck.dismiss(gate.recommendedVersion);
    return { dismissed: true };
  },

  async 'update.apply'() {
    const gate = await versionCheck.state();
    return applyUpdate({ ext, platform: gate.platform, waitReady: waitUpdateReady });
  },
});

/** Whether the Passyble app owns the account: app mode, or nothing chosen and the first run found an app. */
async function accountAppMode() {
  if (!browserVaultSupported()) return true;
  await detecting.catch(() => {});
  const mode = await getVaultMode();
  if (mode) return mode !== VaultMode.BROWSER;
  const got = await ext.storage.local.get(HOST_SEEN_KEY).catch(() => ({}));
  return got?.[HOST_SEEN_KEY] !== 'missing';
}

/** The desktop app's account calls (app mode only); any failure makes account.js use the extension's own account. */
async function appAccountCall(method, params = {}) {
  if (await inBrowserMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'browser mode');
  return agent(method, params, { automatic: true });
}

const appAccount = {
  status: () => appAccountCall('account.status'),
  show: (params) => appAccountCall('app.show_account', params),
};

const PEER_TIMEOUT_MS = 15_000;

/**
 * The same-computer handoff with the Passyble app, straight to the native host (agent() would ask the browser
 * vault in browser mode). Never when no host was found for this browser, nor right after it was unavailable.
 */
const appPeer = {
  async call(method, params = {}) {
    const got = await ext.storage.local.get(HOST_SEEN_KEY).catch(() => ({}));
    if (got?.[HOST_SEEN_KEY] === 'missing' || Date.now() < unavailableUntil) {
      throw stillUnavailable();
    }
    try {
      return await client.request(method, params, { timeoutMs: PEER_TIMEOUT_MS });
    } catch (err) {
      const e = PassError.from(err);
      noteUnavailable(e);
      throw e;
    }
  },
  end() {
    inBrowserMode().then((browser) => { if (browser) client.disconnect(); }).catch(() => {});
  },
};

const account = createAccount({
  ext, appMode: accountAppMode, app: appAccount, peer: appPeer,
  // The Passyble app signed this browser out: the shared vaults of that account close.
  onSignedOut: async () => {
    await forgetUnsaved();
    await local.forgetBadDrafts().catch(() => {});
    return teamsInstance?.signedOut();
  },
});

/** The browser vault's account keys (a linked vault opens with the Passyble password); sends nothing until the user acts. */
const accountKeys = createAccountKeys({
  glue: async () => (await loadWasm((p) => ext.runtime.getURL(p))).glue,
  account,
  local,
  store: defaultKeyStore(),
  session: ext.storage.session,
});

async function linkedBrowserVault() {
  return !!(await accountKeys.vaultLink().catch(() => null));
}

async function requireAccountKeys() {
  if (await accountAppMode()) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The Passyble app on this computer holds the account key');
}

/** The Passyble password and what comes with it, from a page's message (never kept here). */
function accountPasswordParams(msg) {
  const password = typeof msg.password === 'string' ? msg.password : '';
  if (!password || [...password].length > MAX_ACCOUNT_PASSWORD) throw new PassError(ErrorCode.INVALID_PARAMS, 'No Passyble password');
  return {
    password,
    secretKey: typeof msg.secret_key === 'string' ? msg.secret_key.slice(0, 128) : '',
    shared: msg.shared === true,
    email: typeof msg.email === 'string' ? msg.email.slice(0, 254) : '',
  };
}

const TEAMS_SEEN_KEY = `teamsSeen`; // backticks: not a message name (test/i18n.test.js)
let teamsInstance = null;

/** The browser vault's Teams and Family, built on first use; sends no request without a signed-in account with shared vaults. */
function browserTeams() {
  teamsInstance ??= createBrowserTeams({
    glue: async () => (await loadWasm((p) => ext.runtime.getURL(p))).glue,
    local,
    account,
    orgApi: createOrgApi({ account }),
    files: createCloudFiles(),
    sends: createSendClient({ account }),
    store: defaultTeamsStore(),
    keyStore: defaultKnownKeysStore(),
    keptStore: defaultKeptStore(),
    seen: {
      get: async () => (await ext.storage.local.get(TEAMS_SEEN_KEY).catch(() => ({})))?.[TEAMS_SEEN_KEY] || {},
      set: (v) => ext.storage.local.set({ [TEAMS_SEEN_KEY]: v }),
    },
    deviceName: () => deviceName(),
    dropDrafts: async (ids) => { await requireBrowserMode(); await local.keptCall(`draftsDropVaults`, [JSON.stringify(ids)]); },
    homeName: () => t('bannerMyVault'),
    settings: async () => vaultConfig(),
    cloudState: ext.storage?.session ? {
      get: async () => (await ext.storage.session.get(TEAMS_CLOUD_KEY))?.[TEAMS_CLOUD_KEY] ?? null,
      set: async (v) => ext.storage.session.set({ [TEAMS_CLOUD_KEY]: v }),
      remove: async () => ext.storage.session.remove(TEAMS_CLOUD_KEY),
    } : undefined,
    cloudAlarm: setCloudAlarm,
    online: () => globalThis.navigator?.onLine !== false,
  });
  return teamsInstance;
}

// The Cloud device and the check times: storage.session (memory, extension pages only) outlives a sleeping worker.
const TEAMS_CLOUD_KEY = `teamsCloud`; // backticks: not a message name (test/i18n.test.js)

/** The minute alarm of quick Passyble Cloud checks; on only while the plan is live and the vault unlocked. */
async function setCloudAlarm(on) {
  if (!ext.alarms) return;
  if (!on) { await ext.alarms.clear?.(CLOUD_SYNC_ALARM); return; }
  if (!(await ext.alarms.get?.(CLOUD_SYNC_ALARM))) await ext.alarms.create(CLOUD_SYNC_ALARM, { periodInMinutes: CLOUD_SYNC_PERIOD_MIN });
}

/** A quick check of the shared vault files (browser mode); the desktop app keeps its own cadence. */
function cloudPull(reason) {
  return (async () => {
    if (!(await inBrowserMode()) || !(await account.current().catch(() => null))) return setCloudAlarm(false);
    return browserTeams().pull(reason);
  })().catch((err) => console.debug?.('[Passyble] cloud check', err?.code || err));
}

async function teamsHere() {
  if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Use the Passyble app');
  return browserTeams();
}

Object.assign(pageHandlers, {
  async 'teams.model'(msg) {
    if (!(await inBrowserMode())) return null;
    if (!(await account.current().catch(() => null))) return null;
    const out = await browserTeams().refresh({ force: msg?.force === true });
    cloudPull('popup');
    return out;
  },
  /** A quick key confirmation from the popup, after the user compared the fingerprint. */
  async 'teams.confirm'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Confirm people in the Passyble app');
    return browserTeams().confirm(String(msg.org || ''), String(msg.account || ''), String(msg.fingerprint || ''));
  },
  /** Notices of shared vaults the user has read (`ids`, from `teams.model`). */
  async 'teams.dismiss'(msg) {
    if (!(await inBrowserMode())) return null;
    return browserTeams().dismiss((Array.isArray(msg.ids) ? msg.ids : []).slice(0, 50).map(String));
  },
  /** What is known about the older copy of a shared vault, before anything is opened. */
  async 'teams.old-copy'(msg) {
    return (await teamsHere()).oldCopy(String(msg.vault || ''));
  },
  /** Opens that copy (`confirm`, as shown) to read only. */
  async 'teams.old-copy-open'(msg) {
    return (await teamsHere()).openOldCopy(String(msg.vault || ''), String(msg.confirm || ''));
  },
  /** A manager makes a new key from that copy, without the accounts in `remove`. */
  async 'teams.old-copy-confirm'(msg) {
    return (await teamsHere()).confirmOldCopy(String(msg.vault || ''), { confirm: String(msg.confirm || ''),
      itemsMayBeChanged: msg.itemsMayBeChanged === true, compared: msg.compared === true,
      remove: (Array.isArray(msg.remove) ? msg.remove : []).map(String) });
  },
  /** The manager who signed a shared vault's members list, verified after the user compared the fingerprint with them. */
  async 'teams.verify-signer'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Compare fingerprints in the Passyble app');
    return browserTeams().verifySigner(String(msg.vault || ''), String(msg.fingerprint || ''));
  },
  /** Secure send from the popup (browser mode): a text sealed here, the key only in the link. */
  async 'teams.send-create'(msg) {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Use the Passyble app');
    return browserTeams().sendCreate({ text: msg.text, days: msg.days, maxViews: msg.maxViews, password: msg.password });
  },
  /** "Sync now": every vault that syncs, one sync at a time. `{ synced, failed: [{ vault, reason }], no_sync, browser }`. */
  async 'popup.sync'() {
    return vaultSync.syncNow();
  },
});

/** Whether the browser vault has anything that syncs: only shared vaults of Teams and Family (its own vault never does). */
async function browserCanSync() {
  try {
    return hasTeamsApi((await loadWasm((p) => ext.runtime.getURL(p))).glue);
  } catch {
    return false;
  }
}

const vaultSync = createSync({
  browserMode: inBrowserMode,
  appSync: () => callNew(() => agent('sync.now', {})),
  browserSync: async () => {
    const none = { synced: 0, failed: [], no_sync: true };
    if (!(await browserCanSync()) || !(await account.current().catch(() => null))) return none;
    const info = await local.info();
    if (!info.hasVault) throw new PassError(ErrorCode.NO_VAULT, 'No vault in this browser yet');
    // The shared vaults open with the keys of the vault here: unlocked first.
    if (info.locked) throw new PassError(ErrorCode.LOCKED, 'Vault is locked');
    const res = await browserTeams().syncNow();
    return { synced: res.synced, no_sync: res.none,
      failed: res.failed.map((f) => ({ vault: f.vault, reason: t(teamsErrorKey(f.code)) })),
      waiting: (res.waiting || []).map((f) => ({ vault: f.vault, reason: t(teamsErrorKey(f.code)) })) };
  },
});

Object.assign(pageHandlers, {
  /** Signed in or not, and as whom; no token ever leaves the background. */
  async 'account.status'() {
    return account.statusWithApp();
  },
  async 'account.sign-in'() {
    return account.signIn();
  },
  /** A password sign-in made here: the password and the Secret Key never leave the browser. */
  async 'account.password-sign-in'(msg) {
    await requireAccountKeys();
    const { password, secretKey, shared, email } = accountPasswordParams(msg);
    const res = await accountKeys.signIn({ email, password, secretKey, shared });
    if (res.unlocked) refreshActiveBadges();
    return { ...(await account.status()), unlocked: res.unlocked };
  },
  async 'account.keys-state'() {
    const browser = !(await accountAppMode());
    return { available: browser, linked: browser ? await accountKeys.unlockInfo().catch(() => null) : null };
  },
  async 'account.approval-start'(msg) {
    await requireAccountKeys();
    return accountKeys.approvalStart({ email: typeof msg.email === 'string' ? msg.email.slice(0, 254) : '', shared: msg.shared === true });
  },
  /** The request's state: waiting, code (the 6 digits), check (the keys arrived: their fingerprint), denied, expired. */
  async 'account.approval-poll'() {
    await requireAccountKeys();
    return accountKeys.approvalPoll();
  },
  /** `matches` keeps the arrived keys after the user compared fingerprints; anything else drops them. */
  async 'account.approval-confirm'(msg) {
    await requireAccountKeys();
    const res = await accountKeys.approvalConfirm({ matches: msg.matches === true });
    if (res.state === 'done' && res.unlocked) refreshActiveBadges();
    return res;
  },
  async 'account.approval-cancel'() {
    return accountKeys.approvalCancel();
  },

  /** `unsent` (and still signed in) while shared vaults have changes the server doesn't have, unless `discard_unsent`. */
  async 'account.sign-out'(msg) {
    if (msg?.discard_unsent !== true && (await inBrowserMode())) {
      const unsent = await browserTeams().sendUnsent().catch(() => 0);
      if (unsent) return { ...(await account.status()), unsent };
    }
    const out = await account.signOut({ alsoApp: msg?.also_app === true });
    await teamsInstance?.signedOut({ dropKept: true }).catch(() => {});
    await forgetUnsaved();
    await local.forgetBadDrafts().catch(() => {});
    return out;
  },
  async 'account.use-app-account'() {
    return account.useAppAccount();
  },
});

Object.assign(pageHandlers, {
  async 'vault.state'(msg) {
    if (msg?.probe === true) await lookForApp().catch(() => {});
    return vaultState();
  },

  /** To the app: the browser vault is locked and kept. To the browser: only while the Passyble app isn't installed here. */
  async 'vault.set-mode'(msg) {
    if (msg.mode === VaultMode.BROWSER) {
      requireBrowserVault();
      await requireBrowserModeOffered();
      if (!(await vaultState()).has_vault) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser yet');
    } else if (msg.mode !== VaultMode.APP) {
      throw badParams('Bad mode');
    }
    await setVaultMode(msg.mode);
    if (msg.mode === VaultMode.BROWSER) await ext.storage.local.set({ [APP_GONE_KEY]: false }).catch(() => {});
    await onModeChanged();
    return vaultState();
  },

  /** The encrypted vault file (base64url) and its name; it also counts as the backup the delete guard asks for. */
  async 'vault.export'() {
    requireBrowserVault();
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The vault in this browser is not in use');
    const file = await local.exportVault();
    if (!file) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser yet');
    return { file: b64urlEncode(file), name: backupFileName() };
  },

  /** The user's explicit choice while the stored vault file doesn't open: its earlier copy is used, the file itself is kept. */
  async 'vault.use-previous'(msg) {
    requireBrowserVault();
    if (msg.confirmed !== true) throw badParams('Not confirmed');
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The vault in this browser is not in use');
    await local.usePrevious();
    return vaultState();
  },

  /** The stored file that doesn't open, or (`aside`) one kept after another copy took its place. Never counts as a backup. */
  async 'vault.kept-file'(msg) {
    requireBrowserVault();
    const file = await local.keptFile({ aside: msg.aside === true });
    if (!file) throw new PassError(ErrorCode.NOT_FOUND, 'There is no such file');
    return { file: b64urlEncode(file), name: backupFileName().replace(/(\.[^.]*)$/, '-kept$1') };
  },

  /** Deletes the browser vault: only with a copy downloaded in the last hour, and with the master password. */
  async 'vault.delete'(msg) {
    requireBrowserVault();
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The vault in this browser is not in use');
    const password = masterPassword(msg.password);
    const info = await local.info();
    if (!info.hasVault) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser yet');
    if (!(info.backedUpAt > 0 && Date.now() - info.backedUpAt < DELETE_BACKUP_MS)) {
      throw new PassError(ErrorCode.INVALID_STATE, 'Download a backup first', Reason.BACKUP_FIRST);
    }
    if (await linkedBrowserVault()) {
      const params = accountPasswordParams(msg);
      if (info.locked) await accountKeys.unlockVault(params);
      else await accountKeys.verify(params);
    } else if (info.locked) {
      await local.unlock(password);
    } else {
      await local.verifyPassword(password);
    }
    await local.deleteVault();
    await forgetUnsaved();
    await updateMasterTips(info.vaultId, clearMasterTip).catch(() => {});
    return vaultState();
  },

  async 'vault.settings'(msg) {
    const patch = sanitizeVaultSettings(msg.settings || {});
    if (Object.keys(patch).length) await ext.storage.local.set(patch);
    await applyVaultSettings();
    return getVaultSettings();
  },

  /** From Options, or the popup's offer (`tabId`): the app's own unlock closes the popup, the outcome then goes to the page. */
  async 'vault.move'(msg, sender) {
    const tell = (text) => (msg.tabId === undefined ? null : tellAfterPopup(sender, msg.tabId, text).catch(() => {}));
    try {
      const move = await moveToApp(msg);
      tell(moveResultText(move));
    } catch (err) {
      tell(friendlyError(PassError.from(err), { context: 'unlock' }));
      throw err;
    }
    return vaultState();
  },

  async 'vault.move-targets'() {
    if (await inBrowserMode()) return { vaults: [] };
    const linked = await accountKeys.unlockInfo().catch(() => null);
    const list = await agent('vaults.list').catch(() => null);
    const vaults = (Array.isArray(list?.vaults) ? list.vaults : [])
      .filter((v) => v && typeof v.id === 'string' && v.can_edit !== false && v.open !== false)
      .map((v) => ({ id: v.id, name: typeof v.name === 'string' ? v.name.slice(0, 256) : '', home: v.home === true }));
    return { vaults, linked, direct: await heldMove.unlocked().catch(() => false) };
  },

  async 'vault.move-later'() {
    const rec = await storedBrowserVault();
    const move = rec ? await moveRecord(rec.id) : null;
    if (move?.state === MoveState.OFFER) await ext.storage.local.set({ [MOVE_KEY]: { ...move, state: MoveState.LATER } });
    await heldMove.release().catch(() => {});
    return vaultState();
  },

  /** Deletes the browser vault after a move, only when every item is in the Passyble app ('moved'). */
  async 'vault.delete-moved'(msg) {
    requireBrowserVault();
    if (msg.confirmed !== true) throw badParams('Not confirmed');
    if (await inBrowserMode()) throw new PassError(ErrorCode.INVALID_STATE, 'The vault in this browser is in use');
    const rec = await storedBrowserVault();
    if (!rec?.id) throw new PassError(ErrorCode.NO_VAULT, 'There is no vault in this browser');
    if ((await moveRecord(rec.id))?.state !== MoveState.MOVED) {
      throw new PassError(ErrorCode.INVALID_STATE, 'Move the items into the Passyble app first');
    }
    await local.deleteVault();
    await updateMasterTips(rec.id, clearMasterTip).catch(() => {});
    await ext.storage.local.remove(MOVE_KEY).catch(() => {});
    return vaultState();
  },

  /** The core's master password rule for a new password being typed (no secrets in the answer); never logged or kept. */
  async 'vault.check-master'(msg) {
    requireBrowserVault();
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (password.length > MAX_MASTER_PASSWORD) throw badParams('Bad master password');
    return masterPasswordRule(password, msg.names);
  },

  /** Creates a vault kept only in this browser. The master password is never kept and must pass the rule (pass-wasm checks it again). */
  async 'vault.create'(msg) {
    requireBrowserVault();
    await requireBrowserModeOffered();
    const password = masterPassword(msg.password, { create: true });
    if (!(await masterPasswordRule(password, msg.names)).ok) {
      throw new PassError(ErrorCode.INVALID_PARAMS, 'This master password is too easy to guess');
    }
    const res = await local.create(password);
    await updateMasterTips(res.vault_id, clearMasterTip).catch(() => {});
    await useBrowserVault();
    return { vault_id: res.vault_id };
  },

  async 'vault.file-access'(msg) {
    requireBrowserVault();
    const access = await local.fileAccess(vaultFileOf(msg.file));
    if (access?.kind !== 'account') return { kind: access?.kind || 'password' };
    return { kind: 'account', ...(await accountKeys.fileInfo(String(access.account || ''), String(access.ak_id || ''))) };
  },

  async 'vault.open-file'(msg) {
    requireBrowserVault();
    await requireBrowserModeOffered();
    const file = vaultFileOf(msg.file);
    const access = await local.fileAccess(file);
    if (access?.kind === 'account') {
      const res = await accountKeys.openFile(file, access, accountPasswordParams(msg));
      await useBrowserVault();
      return { vault_id: res.vault_id };
    }
    const password = masterPassword(msg.password);
    const res = await local.openFile(file, password);
    await recordMasterTip(password);
    await useBrowserVault();
    return { vault_id: res.vault_id };
  },

  async 'vault.master-tip-dismiss'() {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The vault in this browser is not in use');
    const info = await local.info();
    if (info.hasVault) await updateMasterTips(info.vaultId, dismissMasterTip);
    return vaultState();
  },

  async 'vault.reminder-dismiss'() {
    if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'The vault in this browser is not in use');
    const info = await local.info();
    if (isLocalOnlyVault(info)) {
      await ext.storage.local.set({ [LOCAL_REMINDER_KEY]: dismissLocalReminder(await reminderDismissals(), info.vaultId) });
    }
    return vaultFlags(info);
  },

  async 'vault.check-app'() {
    return checkForApp();
  },

  async 'popup.ask-get'() {
    if (!pendingAsk) return null;
    pendingAsk.shown = true;
    return publicAsk();
  },

  /** The popup's answer to askUser by its token: `cancel`, the master password for `verify`, or `yes`. */
  async 'popup.ask-answer'(msg) {
    const ask = pendingAsk;
    if (!ask || typeof msg.token !== 'string' || msg.token !== ask.token) throw new PassError(ErrorCode.NOT_FOUND, 'Nothing to answer');
    if (msg.cancel === true) { ask.reject(cancelledError()); return { done: true }; }
    if (ask.kind === 'verify') {
      const linked = await linkedBrowserVault();
      const verify = () => (linked ? accountKeys.verify(accountPasswordParams(msg)) : local.verifyPassword(masterPassword(msg.password)));
      const grants = [];
      while (grants.length < (ask.info.grants || 1)) grants.push((await verify()).grant);
      ask.resolve({ grant: grants[0], grants });
      return { done: true };
    }
    if ((ask.kind === 'card' || ask.kind === 'cross' || ask.kind === 'lookalike') && msg.yes === true) { ask.resolve({ yes: true }); return { done: true }; }
    throw badParams('Bad answer');
  },
});

const SEARCH_LIMIT = 20;
// The popup's notes list: the agent's largest page (a note is a title, so this stays small).
const NOTES_LIMIT = 200;
const TYPED_LIMIT = 200;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/;
const TYPED_EDIT_KEYS = new Set(['id', 'kind', 'title', 'notes', 'username', 'password', 'urls', 'favorite', 'data', 'passphrase']);

/** A field name of `items.get` (`password`, `wifi.ssid`, `bank.iban`). */
function fieldName(name) {
  if (typeof name !== 'string' || name.length > 64 || !FIELD_NAME_RE.test(name)) throw badParams('Bad field');
  return name;
}

/** The popup's typed item edit, checked for shape (the vault checks the values and their limits). */
function typedEditParam(edit) {
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) throw badParams('Bad item');
  const out = {};
  for (const [key, value] of Object.entries(edit)) {
    if (!TYPED_EDIT_KEYS.has(key)) throw badParams('Bad item');
    out[key] = value;
  }
  if (!EDITOR_KINDS.includes(out.kind)) throw badParams('Bad kind');
  if (out.id !== undefined) out.id = itemId(out.id);
  for (const key of ['title', 'notes', 'username', 'password', 'passphrase']) {
    if (out[key] !== undefined && typeof out[key] !== 'string') throw badParams(`Bad ${key}`);
  }
  if (out.urls !== undefined && !(Array.isArray(out.urls) && out.urls.length <= 100 && out.urls.every((u) => typeof u === 'string'))) {
    throw badParams('Bad websites');
  }
  if (out.data !== undefined && (!out.data || typeof out.data !== 'object' || Array.isArray(out.data))) throw badParams('Bad fields');
  return out;
}

async function requireBrowserMode() {
  if (!(await inBrowserMode())) throw new PassError(ErrorCode.NOT_SUPPORTED, 'Edit this item in the Passyble app');
}

/**
 * The browser vault asks "Confirm it's you" in the popup when each use is confirmed, then the call goes again with the grant.
 * `grants`: how many secrets the one call reads, each used up with a grant of its own.
 */
async function withGrant(fn, { grants = 1 } = {}) {
  try {
    return await fn(null);
  } catch (err) {
    const e = PassError.from(err);
    if (e.code !== ErrorCode.VERIFICATION_REQUIRED) throw e;
    const res = await askUser('verify', { grants });
    return fn(...res.grants);
  }
}
const FIELD_LIMITS = Object.freeze({ title: 256, username: 512, password: 4096, notes: 20_000 });
const MAX_URLS = 32;
const MAX_URL = 2048;
const URL_RULES = ['subdomains', 'host', 'never'];
const MAX_SITE_QUERY = 256;
const SITE_SUGGESTIONS = 6;
const MAX_TOTP = 2048;
// The native host takes messages up to 8 MiB; leave room for the envelope.
const MAX_CAPTURE = 7 * 1024 * 1024;
// `vaults.set_pins`: the agent takes at most 5 ids of vaults it knows; a few unknown ones may ride along.
const MAX_PIN_IDS = 32;

function badParams(what) {
  return new PassError(ErrorCode.INVALID_PARAMS, what, Reason.BAD_REQUEST);
}

function vaultId(id) {
  if (typeof id !== 'string' || !id || id.length > 128) throw badParams('Bad vault id');
  return id;
}

function itemId(id) {
  if (typeof id !== 'string' || !id || id.length > 128) throw badParams('Bad item id');
  return id;
}

function totpParam(value, allowEmpty) {
  if (value === null && allowEmpty) return null;
  if (typeof value !== 'string' || value.length > MAX_TOTP || (!allowEmpty && !value.trim())) throw badParams('Bad 2FA secret');
  return value;
}

/** Only the editable fields, with their types and lengths checked (the agent checks them again). */
function editFields(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const [key, max] of Object.entries(FIELD_LIMITS)) {
    if (src[key] === undefined) continue;
    if (typeof src[key] !== 'string' || src[key].length > max) throw badParams(`Bad ${key}`);
    out[key] = src[key];
  }
  if (src.urls !== undefined) {
    if (!Array.isArray(src.urls) || src.urls.length > MAX_URLS ||
      !src.urls.every((u) => typeof u === 'string' && u.length <= MAX_URL)) throw badParams('Bad websites');
    out.urls = [...src.urls];
  }
  if (src.totp !== undefined) out.totp = totpParam(src.totp, true);
  if (src.url_rules !== undefined) {
    if (!Array.isArray(src.url_rules) || src.url_rules.length > MAX_URLS || !src.url_rules.every((r) => r && typeof r.url === 'string' &&
      r.url.length <= MAX_URL && URL_RULES.includes(r.rule))) throw badParams('Bad website rules');
    out.url_rules = src.url_rules.map(({ url, rule }) => ({ url, rule }));
  }
  return out;
}

function noteFields(input) {
  const src = input && typeof input === 'object' ? input : {};
  const title = typeof src.title === 'string' ? src.title.trim() : '';
  const notes = typeof src.notes === 'string' ? src.notes : '';
  if (!title || title.length > FIELD_LIMITS.title) throw badParams('Bad title');
  if (src.notes !== undefined && typeof src.notes !== 'string') throw badParams('Bad notes');
  if (notes.length > FIELD_LIMITS.notes) throw badParams('Bad notes');
  return { title, notes };
}

async function editCall(method, params, unlockOpts) {
  return withUnlock(() => editAgent(method, params), unlockOpts);
}

async function editAgent(method, params) {
  try {
    return await agent(method, params);
  } catch (err) {
    const e = PassError.from(err);
    if (e.code === ErrorCode.INVALID_PARAMS && /unknown method/i.test(e.message)) {
      throw new PassError(ErrorCode.NOT_SUPPORTED, 'This Passyble desktop app is too old to edit logins', Reason.NEEDS_UPDATE);
    }
    throw e;
  }
}

/** `data:image/png;base64,…` → base64url without padding, the protocol's form for binary values. */
function dataUrlToB64url(dataUrl) {
  const comma = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
  if (comma < 0 || !/;base64$/i.test(dataUrl.slice(0, comma))) throw new PassError(ErrorCode.CANT_READ_PAGE, "Can't read this page");
  return dataUrl.slice(comma + 1).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A screenshot of the active tab (PNG, or JPEG when too big for the native host), sent to the agent once and not kept. */
async function captureTab(tabId) {
  const tab = await ext.tabs.get(Number(tabId));
  requireWebUrl(tab?.url);
  if (!tab.active) throw new PassError(ErrorCode.OPEN_QR_PAGE_FIRST, 'Open the page with the QR code first');
  let dataUrl;
  try {
    dataUrl = await ext.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    if (dataUrl.length > MAX_CAPTURE) dataUrl = await ext.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 92 });
  } catch {
    throw new PassError(ErrorCode.CANT_READ_PAGE, "Can't read this page");
  }
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_CAPTURE) throw new PassError(ErrorCode.PAGE_TOO_LARGE, t('bgPageTooLarge'));
  return { url: tab.url, image: dataUrlToB64url(dataUrl) };
}

const UI_FONT_FILES = [
  ['src/ui/fonts/space-grotesk-latin-wght-normal.woff2', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD'],
  ['src/ui/fonts/space-grotesk-latin-ext-wght-normal.woff2', 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF'],
];
let uiFontPromise = null;

function uiFont() {
  if (!uiFontPromise) {
    uiFontPromise = Promise.all(UI_FONT_FILES.map(async ([path, range]) => {
      const res = await fetch(ext.runtime.getURL(path));
      if (!res.ok) throw new Error(`font ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { data: btoa(bin), range };
    })).then((faces) => ({ faces })).catch((err) => { uiFontPromise = null; throw err; });
  }
  return uiFontPromise;
}

const cardSave = createCardSave({
  agent, withUnlock, getSettings, agentFeatures, tabState, tabs, frameUrl,
  isNeverSave: (url) => isNeverSave(url, NEVER_SAVE_CARDS_KEY),
  addNeverSave: (url) => addNeverSave(url, NEVER_SAVE_CARDS_KEY),
  sendToTop: (tabId, message) => ext.tabs.sendMessage(tabId, message, { frameId: 0 }),
  extensionUrl: (path) => ext.runtime.getURL(path),
});
Object.assign(contentHandlers, cardSave.contentHandlers);
Object.assign(pageHandlers, cardSave.pageHandlers);

async function openSharedVaults() {
  const teams = browserTeams();
  return (await teams.ensureOpen().catch(() => false)) ? teams : null;
}

const ownItems = createOwnItems({
  local, browserOnly: requireBrowserMode, itemId, editFields, totpParam, changed: () => vaultChanged(),
  teams: openSharedVaults,
  run: (fn, msg) => withUnlock(() => withGrant(fn), promptFor(msg)),
});
Object.assign(pageHandlers, ownItems.pageHandlers);

const kept = createKept({
  session: ext.storage?.session, local, browserOnly: requireBrowserMode, teams: openSharedVaults,
  run: (fn, msg, grants) => withUnlock(() => withGrant(fn, { grants }), promptFor(msg)),
  itemOf: (kind, id, grant) => (kind === 'login' ? ownItems.login(id, grant) : local.typedItem(id, grant)),
  merge: async (draft, current) => {
    const { glue } = await loadWasm((p) => ext.runtime.getURL(p));
    const out = JSON.parse(glue.draftMerge(JSON.stringify(draft), JSON.stringify(current)));
    if (out.error) throw new PassError(out.error.code, out.error.message);
    return out.result;
  },
});
Object.assign(pageHandlers, kept.pageHandlers);

const noteClip = createNoteClip({ ext, agent, editCall, noteFields, itemId });
Object.assign(pageHandlers, noteClip.pageHandlers);

// HTTP sign-in prompts (basic and digest auth): the listener is added here, at the worker's first run.
const httpAuth = createHttpAuth({ api: ext, agent, withUnlock, gecko: isGecko, safari });
Object.assign(pageHandlers, httpAuth.pageHandlers);

// Read-only below the minimum version (forced updates): content scripts get only these, extension pages lose
// these too, and agent() refuses the rest of what isn't view or copy.
const CONTENT_WHILE_READ_ONLY = new Set(['ui.font', 'menu.target', 'clipboard.copied']);
const REFUSED_WHILE_READ_ONLY = new Set([
  'popup.fill', 'popup.fill-cross', 'popup.copy', 'popup.totp', 'popup.edit-get', 'popup.edit-save', 'popup.edit-move', 'popup.edit-delete',
  'popup.edit-restore', 'popup.totp-check', 'popup.totp-scan', 'popup.totp-attach', 'popup.note-create', 'popup.generate-email', 'popup.server-pair',
  'popup.identity-copy', 'popup.typed-get', 'popup.typed-save', 'popup.typed-delete',
  'popup.login-get', 'popup.login-code', 'popup.login-save', 'popup.login-delete', 'popup.login-totp-check', 'popup.trash-restore', 'popup.trash-delete',
  'popup.draft-put', 'popup.draft-open', 'popup.generated-delete', 'popup.generated-clear',
  'clip.append', 'clip.create', 'save.edit-get', 'save.edit-set', 'card.edit-get', 'card.edit-set', 'vault.create', 'vault.open-file',
]);

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || sender.id !== ext.runtime.id) return false;
  let handler = null;
  if (isExtensionPage(sender)) handler = pageHandlers[msg.type];
  else if (sender.tab && typeof sender.tab.id === 'number') handler = contentHandlers[msg.type];
  if (!handler) return false;
  const page = isExtensionPage(sender);
  Promise.resolve()
    .then(async () => {
      const refused = page ? REFUSED_WHILE_READ_ONLY.has(msg.type) : !CONTENT_WHILE_READ_ONLY.has(msg.type);
      if (refused && await versionCheck.blocked()) throw extensionUpdateError();
      return handler(msg, sender);
    })
    .then((result) => sendResponse({ ok: true, result: result ?? null }),
      (err) => sendResponse({ ok: false, error: PassError.from(err).toJSON() }));
  return true; // async response
});

function focusFrame(tabId) {
  const f = tabs.get(tabId)?.focus;
  return f && Date.now() - f.at < FOCUS_TTL_MS ? f.frameId : 0;
}

async function sendToFrame(tabId, message, frameId) {
  return ext.tabs.sendMessage(tabId, message, { frameId });
}

const FRAME_SEARCH_MS = 450;
const FRAMES_MAX = 10;
/** What a command needs a frame to have. Not `cmd.fill-cross`: a login of another site never belongs to an embedded page. */
const FRAME_COMMANDS = { 'cmd.fill-item': 'login', 'cmd.fill-login': 'login', 'cmd.fill-otp': 'otp' };
/** The search on its way: { tabId, token, found: Map<frameId, { frameId, url, area }> } */
let frameSearch = null;

/**
 * Embedded frames that show a sign-in form and whose address (as the browser reports it) has the login `id`, or
 * any login, by the rules every fill follows; the biggest first. The fill itself is checked again by the agent.
 */
async function matchingFrames(tabId, want, id) {
  const search = { tabId, token: crypto.randomUUID(), found: new Map() };
  frameSearch = search;
  try {
    // To every frame; only the first answer comes back this way, so each one reports by itself.
    Promise.resolve(ext.tabs.sendMessage(tabId, { type: 'cmd.login-frame', want, token: search.token })).catch(() => {});
    await new Promise((r) => setTimeout(r, FRAME_SEARCH_MS));
  } finally {
    if (frameSearch === search) frameSearch = null;
  }
  const out = [];
  for (const frame of [...search.found.values()].sort((a, b) => b.area - a.area).slice(0, FRAMES_MAX)) {
    if (!isWebUrl(frame.url)) continue;
    const res = await agent('logins.find', { url: frame.url }, { automatic: true }).catch(() => null);
    const items = Array.isArray(res?.items) ? res.items : [];
    if (id ? items.some((i) => i.id === id) : items.length) out.push(frame.frameId);
  }
  return out;
}

/**
 * Sends a fill command to the frame that last had a login field focused, else to the top frame, and when that one has no
 * sign-in form to a matching frame that shows one.
 */
async function sendToFillFrame(tabId, message) {
  const frameId = focusFrame(tabId);
  if (frameId !== 0) {
    try {
      const res = await sendToFrame(tabId, message, frameId);
      // Another site's login is asked for once: refused or used up there, no other frame is tried.
      if (res?.ok || (message.type === 'cmd.fill-cross' && !tabState(tabId).crossFill)) return res;
    } catch { /* frame gone: fall back to the top frame */ }
  }
  const want = FRAME_COMMANDS[message.type];
  const top = want ? await sendToFrame(tabId, { type: 'cmd.login-frame', want }, 0).catch(() => null) : null;
  if (top?.ok === false) {
    for (const other of await matchingFrames(tabId, want, message.id)) {
      const res = await sendToFrame(tabId, message, other).catch(() => null);
      if (res?.ok) return res;
    }
  }
  try {
    return await sendToFrame(tabId, message, 0);
  } catch {
    // No content script (tab opened before install): inject, then wait for main.js to load.
    await injectContentScripts(tabId);
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try { return await sendToFrame(tabId, message, 0); } catch { /* not ready yet */ }
    }
    throw new PassError(ErrorCode.CANNOT_RUN_HERE, t('bgCannotRunHere'));
  }
}

/** The passphrase wordlist, read as a file when one is asked for: a service worker can't import() it. */
async function passphraseWords() {
  const text = await (await fetch(ext.runtime.getURL('src/shared/passphrase-words.js'))).text();
  return wordsOf(/`([^`]*)`/.exec(text)?.[1]);
}

const commands = createCommands({
  ext,
  isWebUrl,
  blocked: () => versionCheck.blocked(),
  sendToFillFrame,
  notify: (tabId, text) => sendToFrame(tabId, { type: 'cmd.notice', text }, 0),
  failed: tellFailure,
  tell: tellResult,
  lock: () => pageHandlers['popup.lock'](),
  generate: async (url) => {
    const symbols = !(url && await prefersNoSymbols(url).catch(() => false));
    return generateNow({ options: await generatorOptions(), symbols, ask: (params) => contentHandlers.generate(params), words: passphraseWords });
  },
  copy: async (password, byAgent, tab) => {
    if (byAgent) {
      try {
        await contentHandlers['generate.copy']({ password }, { tab });
        await copied.remember(COPIED, password);
        return { ok: true, byApp: true };
      } catch { /* an older desktop app: the browser's clipboard */ }
    }
    const ok = await writeClipboard(ext, password).catch(() => false);
    if (ok) await clipboardClearer.schedule(password).catch(() => {});
    if (ok) await copied.remember(COPIED, password);
    if (ok && byAgent) noteGenerated(password, tab).catch(() => {});
    return { ok, byApp: false };
  },
  sync: () => vaultSync.syncNow(),
  syncText: (outcome) => syncOutcome(outcome).text,
  t,
  errorText: (err) => friendlyError(PassError.from(err)),
});

ext.commands?.onCommand.addListener((command, tab) => {
  commands.handle(command, tab).catch((err) => console.warn('[Passyble] command failed', err));
});

const MENU_ID = 'pass-fill';
const MENU_GENERATE = 'pass-generate';
const MENU_GENERATE_PLAIN = 'pass-generate-plain';
const MENU_USERNAME = 'pass-generate-username';
const MENU_ALIAS = 'pass-generate-alias';
const WEB_PAGES = ['http://*/*', 'https://*/*'];

async function createMenus() {
  try { await ext.contextMenus.removeAll(); } catch { /* none yet */ }
  ext.contextMenus.create({ id: MENU_ID, title: t('ctxFill'), contexts: ['editable'],
    documentUrlPatterns: WEB_PAGES }, () => void ext.runtime.lastError);
  // Hidden until a content script reports a right-click on a password field ('menu.target').
  generateMenuVisible = false;
  for (const [id, title] of [[MENU_GENERATE, t('ctxGenerate')], [MENU_GENERATE_PLAIN, t('ctxGenerateNoSymbols')]]) {
    ext.contextMenus.create({ id, title, contexts: ['editable'], documentUrlPatterns: WEB_PAGES, visible: false },
      () => void ext.runtime.lastError);
  }
  // Hidden until a username or e-mail field is right-clicked and the desktop app can (setUsernameMenusVisible).
  for (const [id, title] of [[MENU_USERNAME, t('ctxGenerateUsername')], [MENU_ALIAS, t('ctxGenerateAlias')]]) {
    menuVisible.set(id, false);
    ext.contextMenus.create({ id, title, contexts: ['editable'], documentUrlPatterns: WEB_PAGES, visible: false },
      () => void ext.runtime.lastError);
  }
  ext.contextMenus.create({ id: MENU_SAVE_SELECTION, title: t('ctxSaveSelection'), contexts: ['selection'],
    documentUrlPatterns: WEB_PAGES }, () => void ext.runtime.lastError);
}

/**
 * Context menus can't be limited to one kind of input, so the generate items are shown or hidden on each
 * right-click (`menu.target`). The browser may build the menu before the update lands; the frame checks the click again.
 */
let generateMenuVisible = false;
function setGenerateMenuVisible(visible) {
  if (visible === generateMenuVisible) return;
  generateMenuVisible = visible;
  for (const id of [MENU_GENERATE, MENU_GENERATE_PLAIN]) {
    try {
      ext.contextMenus.update(id, { visible }, () => void ext.runtime.lastError);
    } catch { /* menu not created yet */ }
  }
}

const menuVisible = new Map();
const ALIAS_OPTIONS_TTL_MS = 30_000;
let aliasOptions = null;
let usernameMenusSeq = 0; // only the latest right-click decides
async function setUsernameMenusVisible(usernameField) {
  const seq = ++usernameMenusSeq;
  let username = false;
  let alias = false;
  if (usernameField) {
    try {
      const features = await agentFeatures({ automatic: true });
      username = features.includes('generate.username');
      alias = features.includes('generate.email') && (await aliasServicesSetUp());
    } catch { /* Passyble not running: nothing to offer */ }
  }
  if (seq !== usernameMenusSeq) return;
  setMenuVisible(MENU_USERNAME, username);
  setMenuVisible(MENU_ALIAS, alias);
}

async function aliasServicesSetUp() {
  if (aliasOptions && Date.now() - aliasOptions.at < ALIAS_OPTIONS_TTL_MS) return aliasOptions.any;
  try {
    const opts = await agent('generate.options', {}, { automatic: true });
    aliasOptions = { at: Date.now(), any: Array.isArray(opts?.aliases) && opts.aliases.length > 0 };
  } catch {
    return aliasOptions?.any ?? false; // locked: what the last answer said
  }
  return aliasOptions.any;
}

function setMenuVisible(id, visible) {
  if ((menuVisible.get(id) ?? false) === visible) return;
  menuVisible.set(id, visible);
  try {
    ext.contextMenus.update(id, { visible }, () => void ext.runtime.lastError);
  } catch { /* menu not created yet */ }
}

// "Generate e-mail alias" was clicked in this frame: its `generate.email` may create one alias.
const ALIAS_CLICK_TTL_MS = 60_000;
let aliasClick = null;

async function sendToFrameInjecting(tabId, message, frameId) {
  try {
    return await sendToFrame(tabId, message, frameId);
  } catch {
    await injectContentScripts(tabId);
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try { return await sendToFrame(tabId, message, frameId); } catch { /* not ready yet */ }
    }
    throw new PassError(ErrorCode.CANNOT_RUN_HERE, t('bgCannotRunHere'));
  }
}

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  if (await versionCheck.blocked()) return; // read-only until updated: nothing fills or generates into a page
  if (info.menuItemId === MENU_SAVE_SELECTION) {
    noteClip.onMenuClick(info, tab).catch(() => console.warn('[Passyble] the note chooser did not open'));
    return;
  }
  if (info.menuItemId === MENU_GENERATE || info.menuItemId === MENU_GENERATE_PLAIN) {
    // The frame that was right-clicked fills the field it remembers from the `contextmenu` event.
    const symbols = info.menuItemId === MENU_GENERATE;
    sendToFrameInjecting(tab.id, { type: 'cmd.generate-here', symbols }, info.frameId ?? 0)
      .catch((err) => tellFailure(tab, err));
    return;
  }
  if (info.menuItemId === MENU_USERNAME || info.menuItemId === MENU_ALIAS) {
    const kind = info.menuItemId === MENU_ALIAS ? 'alias' : 'username';
    const frameId = info.frameId ?? 0;
    if (kind === 'alias') aliasClick = { tabId: tab.id, frameId, at: Date.now() };
    sendToFrameInjecting(tab.id, { type: 'cmd.generate-username-here', kind }, frameId)
      .catch((err) => tellFailure(tab, err));
    return;
  }
  if (info.menuItemId !== MENU_ID) return;
  sendToFrame(tab.id, { type: 'cmd.fill-login', fromContextMenu: true }, info.frameId ?? 0)
    .catch(() => sendToFillFrame(tab.id, { type: 'cmd.fill-login', fromContextMenu: true }))
    .catch((err) => tellFailure(tab, err));
});

/** Injects content scripts into tabs that were open before install / update. */
async function injectContentScripts(tabId) {
  const target = { tabId, allFrames: true };
  try {
    await ext.scripting.executeScript({ target, files: ['src/content/bridge.js'] });
    await ext.scripting.executeScript({ target, files: ['src/content/webauthn-main.js'], world: 'MAIN' });
    await ext.scripting.executeScript({ target, files: ['src/content/loader.js'] });
  } catch { /* restricted page (store, settings) or tab gone */ }
}

async function showWelcomeOnce() {
  const { welcomeShown } = await ext.storage.local.get({ welcomeShown: false });
  if (welcomeShown) return;
  await ext.storage.local.set({ welcomeShown: true });
  await openWelcome();
}

ext.runtime.onInstalled.addListener(async (details) => {
  createMenus();
  // Removes stale settings. Backticks: not message names (test/i18n.test.js looks at quoted strings).
  Promise.resolve().then(() => ext.storage.local.remove(`revealFilled`)).catch(() => {});
  Promise.resolve().then(() => ext.storage.local.remove(`vaultAppTip`)).catch(() => {});
  Promise.resolve().then(() => ext.storage.local.remove(`popupTypeFilter`)).catch(() => {});
  Promise.resolve().then(() => ext.storage.local.remove(`vaultHostProbeAt`)).catch(() => {});
  // Firefox reports 'install' each time a temporary add-on is loaded, so `welcomeShown` keeps it to one tab.
  if (details?.reason === 'install') {
    detecting = detectMode().catch(() => {});
    showWelcomeOnce().catch(() => {});
  } else if (details?.reason === 'update') {
    lookForApp({ every: 0 }).catch(() => {});
  }
  versionCheck.check().catch(() => {});
  const open = await ext.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const tab of open) injectContentScripts(tab.id);
});
ext.runtime.onStartup?.addListener(() => {
  forgetUnsaved();
  createMenus();
  versionCheck.check().catch(() => {});
  lookForApp({ every: 0 }).catch(() => {});
});
// A Chromium service worker starts often: the stored decision at once, a check when one is due.
versionCheck.start().catch(() => {});

// The count is drawn into the icon (the browser's badge covers half of it), falling back to the badge
// without OffscreenCanvas.
const ICON_SIZES = [16, 24, 32];
const iconCache = new Map();
let baseIcon = null;

// The count's characters as strokes in a 1 x 1 box (no text rendering: fillText in a service
// worker's OffscreenCanvas can take the worker down, and then every message to it fails).
const GLYPHS = {
  0: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
  1: [[[0.2, 0.2], [0.55, 0], [0.55, 1]]],
  2: [[[0, 0], [1, 0], [1, 0.5], [0, 0.5], [0, 1], [1, 1]]],
  3: [[[0, 0], [1, 0], [1, 1], [0, 1]], [[0.15, 0.5], [1, 0.5]]],
  4: [[[0, 0], [0, 0.55], [1, 0.55]], [[0.8, 0], [0.8, 1]]],
  5: [[[1, 0], [0, 0], [0, 0.5], [1, 0.5], [1, 1], [0, 1]]],
  6: [[[1, 0], [0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5]]],
  7: [[[0, 0], [1, 0], [0.45, 1]]],
  8: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]], [[0, 0.5], [1, 0.5]]],
  9: [[[1, 0.5], [0, 0.5], [0, 0], [1, 0], [1, 1], [0, 1]]],
  '+': [[[0.5, 0.1], [0.5, 0.9]], [[0.1, 0.5], [0.9, 0.5]]],
};

function drawGlyphs(g, text, cx, cy, h) {
  const w = h * 0.6;
  const gap = h * 0.3;
  let x = cx - (text.length * w + (text.length - 1) * gap) / 2;
  const top = cy - h / 2;
  for (const ch of text) {
    for (const line of GLYPHS[ch] || []) {
      g.beginPath();
      line.forEach(([px, py], i) => (i ? g.lineTo : g.moveTo).call(g, x + px * w, top + py * h));
      g.stroke();
    }
    x += w + gap;
  }
}

async function countIcon(n, otp) {
  const key = `${n}:${otp ? 1 : 0}`;
  if (iconCache.has(key)) return iconCache.get(key);
  baseIcon ??= fetch(ext.runtime.getURL('icons/icon-128.png')).then((r) => r.blob()).then((b) => createImageBitmap(b));
  const logo = await baseIcon;
  // At a 2FA step the mark is inverted: the app has no colours of its own for it.
  const [ink, paper] = otp ? ['#ffffff', '#111111'] : ['#111111', '#ffffff'];
  const out = {};
  for (const size of ICON_SIZES) {
    const canvas = new OffscreenCanvas(size, size);
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(logo, 0, 0, size, size);
    if (n > 0) {
      const text = n > 9 ? '9+' : String(n);
      const r = size * (text.length > 1 ? 0.3 : 0.25);
      const cx = size - r;
      const cy = r;
      g.beginPath();
      g.arc(cx, cy, r + Math.max(1, size / 16), 0, Math.PI * 2);
      g.fillStyle = paper;
      g.fill();
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fillStyle = ink;
      g.fill();
      g.strokeStyle = paper;
      g.lineWidth = Math.max(1, size / 14);
      g.lineCap = 'round';
      g.lineJoin = 'round';
      drawGlyphs(g, text, cx, cy, r * (text.length > 1 ? 0.8 : 1.05));
    }
    out[size] = g.getImageData(0, 0, size, size);
  }
  iconCache.set(key, out);
  return out;
}

async function showCount(action, tabId, n, otp) {
  if (typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function' && action.setIcon) {
    try {
      await action.setIcon({ tabId, imageData: await countIcon(n, otp) });
      action.setBadgeText({ tabId, text: '' }).catch(() => {});
      return;
    } catch { /* fall back to the badge */ }
  }
  action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  action.setBadgeBackgroundColor?.({ tabId, color: '#111111' })?.catch?.(() => {});
}

async function updateBadge(tabId, url) {
  const action = ext.action;
  if (!action) return;
  const set = (n, title, otp = false) => {
    showCount(action, tabId, n, otp);
    action.setTitle({ tabId, title }).catch(() => {});
  };
  if (!isWebUrl(url)) { set(0, t('actionTitle')); return; }
  try {
    const found = await agent('logins.find', { url }, { automatic: true });
    const n = (found.items || []).length;
    const title = n ? tp(found.locked ? 'badgeLoginsLocked' : 'badgeLogins', n) : found.locked ? t('badgeLocked') : t('actionTitle');
    set(n, title, !!found.pending_otp);
  } catch (err) {
    const code = PassError.from(err).code;
    set(0, code === ErrorCode.LOCKED ? t('badgeLocked') : code === ErrorCode.AGENT_UNAVAILABLE ? t(PassError.from(err).reason === Reason.APP_FROZEN ? 'popupFrozenTitle' : 'badgeNotRunning')
      : t('actionTitle'));
  }
}

async function refreshActiveBadges() {
  try {
    for (const tab of await ext.tabs.query({ active: true })) updateBadge(tab.id, tab.url);
  } catch { /* ignore */ }
}

async function broadcastToActiveTabs(message) {
  try {
    for (const tab of await ext.tabs.query({ active: true })) {
      ext.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  } catch { /* ignore */ }
}

ext.tabs.onActivated.addListener(async ({ tabId }) => {
  try { updateBadge(tabId, (await ext.tabs.get(tabId)).url); } catch { /* tab gone */ }
});
ext.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && tab.active) updateBadge(tabId, tab.url);
});
