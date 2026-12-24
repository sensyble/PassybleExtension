import { ErrorCode, PassError, Reason } from '../shared/errors.js';

export const HOST_NAME = 'com.sensyble.pass';

function portClosed(reason) {
  const err = new PassError(ErrorCode.AGENT_UNAVAILABLE, reason);
  err.portClosed = true;
  return err;
}

// Methods that wait for a human (unlock window, passkey consent) get long timeouts.
const DEFAULT_TIMEOUT_MS = 30_000;
const METHOD_TIMEOUTS_MS = {
  unlock: 10 * 60_000,
  'unlock.hello': 3 * 60_000,
  // Nobody is asked anything: only the key derivation, and the server after a password change elsewhere.
  'unlock.password': 90_000,
  'passkey.create': 10 * 60_000,
  'passkey.get': 10 * 60_000,
  // Popup editor: may wait for Windows Hello.
  'logins.get_for_edit': 3 * 60_000,
  'logins.update': 3 * 60_000,
  'logins.create': 3 * 60_000,
  'logins.delete': 3 * 60_000,
  'items.move': 3 * 60_000,
  'totp.set': 3 * 60_000,
  'logins.fill': 3 * 60_000,
  'logins.fill_cross': 3 * 60_000,
  'logins.copy': 3 * 60_000,
  'totp.get': 3 * 60_000,
  'totp.popup': 3 * 60_000,
  'cards.fill': 3 * 60_000,
  'items.get': 3 * 60_000,
  'items.reveal': 3 * 60_000,
  'notes.get': 3 * 60_000,
  'attachments.list': 3 * 60_000,
  'attachments.read': 3 * 60_000,
  // The desktop app asks the alias service (up to two requests of 30 s).
  'generate.email': 90_000,
  'server.pair': 10 * 60_000,
};

/** Methods that may ask the person something in the app: a window of its own, or Windows Hello. */
export function asksPerson(method) {
  return (METHOD_TIMEOUTS_MS[method] ?? 0) >= 3 * 60_000;
}

// Ends once `status` says the app's windows hang (`ui_stuck`): nobody can answer it any more. A card, and another
// site's login, are confirmed in a window of the app every time.
const ENDS_WHEN_STUCK = new Set(['unlock', 'unlock.hello', 'cards.fill', 'logins.fill_cross']);

// Whether the app still answers while a request waits: `status` goes out this long after the last sign of life, and
// again until the request is answered. The app answers it on a thread of its own, also while a prompt is open.
const PROBE_AFTER_MS = 4000;
/** No answer to that `status` for this long: the app is frozen. */
const PROBE_LIMIT_MS = 6000;
/** The first answer on a new port takes longer: the host may start the app first and waits up to 15 s for it. */
const FIRST_ANSWER_MS = 20_000;

function appFrozen() {
  return new PassError(ErrorCode.AGENT_UNAVAILABLE, 'Passyble stopped answering', Reason.APP_FROZEN);
}

export function appStuck() {
  return new PassError(ErrorCode.AGENT_UNAVAILABLE, "Passyble's windows don't answer", Reason.APP_STUCK);
}

/**
 * Client for the native messaging host. A port that disconnects rejects everything pending with
 * `agent_unavailable` and `portClosed: true`: unlike the host's own `agent_unavailable` answer, the same
 * request may work on a fresh port. An app that stops answering altogether rejects everything pending with
 * `agent_unavailable` and the reason `app_frozen` within seconds, however long the request itself may take.
 */
export class NativeClient {
  constructor({ connect, lastError = () => undefined, hostName = HOST_NAME,
    setTimeout: st = globalThis.setTimeout.bind(globalThis),
    clearTimeout: ct = globalThis.clearTimeout.bind(globalThis),
    probe = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
    now = () => Date.now() }) {
    this._connect = connect;
    this._lastError = lastError;
    this._hostName = hostName;
    this._setTimeout = st;
    this._clearTimeout = ct;
    this._probeTimers = probe;
    this._now = now;
    this._port = null;
    this._answered = false; // this port answered something already
    this._lost = false;     // a port that had answered closed by itself, and the app hasn't answered since
    this._heard = 0;        // messages received
    this._watchTimer = null;
    this._probeId = null;   // the `status` this client asked by itself
    this._nextId = 1;
    this._pending = new Map();
    this._listeners = new Map();
    this.lastDisconnectReason = null;
  }

  get connected() {
    return this._port !== null;
  }

  get pendingCount() {
    return this._pending.size;
  }

  request(method, params = {}, { timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = this._ensurePort();
      } catch (err) {
        reject(new PassError(ErrorCode.AGENT_UNAVAILABLE, `Cannot reach the Passyble desktop app: ${err?.message || err}`));
        return;
      }
      const id = this._allocId();
      const ms = timeoutMs ?? METHOD_TIMEOUTS_MS[method] ?? DEFAULT_TIMEOUT_MS;
      const timer = this._setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        this._stopWatch();
        reject(new PassError(ErrorCode.TIMEOUT, `Passyble did not answer "${method}" in time`));
      }, ms);
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        port.postMessage({ id, method, params });
      } catch (err) {
        // The port died between _ensurePort() and now.
        const entry = this._pending.get(id);
        this._pending.delete(id);
        this._clearTimeout(timer);
        this._dropPort();
        entry?.reject(portClosed(err?.message || 'Port closed'));
        return;
      }
      this._watch();
    });
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event)?.delete(fn);
  }

  disconnect() {
    const port = this._port;
    this._lost = false;
    this._dropPort();
    try { port?.disconnect(); } catch { /* already closed */ }
    this._rejectAll('Disconnected');
  }

  _allocId() {
    for (;;) {
      const id = this._nextId;
      this._nextId = this._nextId >= 0x7fffffff ? 1 : this._nextId + 1;
      if (!this._pending.has(id)) return id;
    }
  }

  _ensurePort() {
    if (this._port) return this._port;
    const port = this._connect(this._hostName);
    if (!port) throw new Error('connectNative returned no port');
    const onMessage = (msg) => this._onMessage(msg);
    const onDisconnect = (p) => this._onDisconnect(port, p);
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    this._port = port;
    this._answered = false;
    return port;
  }

  _dropPort() {
    this._port = null;
    this._stopWatch(true);
  }

  /** While something waits for an answer: asks `status` now and then, and gives up once that goes unanswered too. */
  _watch() {
    if (this._watchTimer !== null || !this._port || !this._pending.size) return;
    const heard = this._heard;
    this._watchIn(PROBE_AFTER_MS, () => {
      this._watchTimer = null;
      if (!this._port || !this._pending.size) return;
      if (this._heard === heard) this._probe();
      else this._watch();
    });
  }

  _watchIn(ms, fn) {
    this._watchTimer = this._probeTimers.setTimeout(fn, ms);
    this._watchTimer?.unref?.(); // Node (tests) only
  }

  _probe() {
    const port = this._port;
    const heard = this._heard;
    const limit = this._answered ? PROBE_LIMIT_MS : FIRST_ANSWER_MS;
    const asked = this._now();
    const id = this._allocId();
    this._probeId = id;
    try {
      port.postMessage({ id, method: 'status', params: {} });
    } catch {
      return; // the port's own disconnect answers what waits
    }
    this._watchIn(limit, () => {
      this._watchTimer = null;
      if (this._port !== port || !this._pending.size) return;
      if (this._heard !== heard) { this._watch(); return; }
      // The computer slept meanwhile: the app gets its time again.
      if (this._now() - asked > limit * 2) { this._probe(); return; }
      const entries = [...this._pending.values()];
      this._pending.clear();
      for (const entry of entries) {
        this._clearTimeout(entry.timer);
        entry.reject(appFrozen());
      }
    });
  }

  _stopWatch(force = false) {
    if (this._watchTimer === null || (!force && this._pending.size)) return;
    this._probeTimers.clearTimeout(this._watchTimer);
    this._watchTimer = null;
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    this._heard += 1;
    this._answered = true;
    if (msg.id !== undefined && msg.id !== null) {
      const id = typeof msg.id === 'string' ? Number(msg.id) : msg.id;
      this._settle(id, msg.result, msg.error);
    } else if (typeof msg.event === 'string') {
      this._emit(msg.event, msg.data ?? {});
    }
    // The host answers `agent_unavailable` by itself while the app isn't there yet.
    if (this._lost && msg.error?.code !== ErrorCode.AGENT_UNAVAILABLE) {
      this._lost = false;
      this._emit('reconnected', {});
    }
  }

  _settle(id, result, error) {
    const entry = this._pending.get(id);
    if (!entry) {
      if (id === this._probeId && result?.ui_stuck === true) this._endStuck();
      return;
    }
    this._pending.delete(id);
    this._clearTimeout(entry.timer);
    this._stopWatch();
    if (error) {
      entry.reject(new PassError(typeof error.code === 'string' ? error.code : ErrorCode.INTERNAL,
        typeof error.message === 'string' ? error.message : undefined));
    } else {
      entry.resolve(result ?? {});
    }
  }

  _endStuck() {
    for (const [id, entry] of [...this._pending]) {
      if (!ENDS_WHEN_STUCK.has(entry.method)) continue;
      this._pending.delete(id);
      this._clearTimeout(entry.timer);
      entry.reject(appStuck());
    }
    this._stopWatch();
  }

  _onDisconnect(port, p) {
    if (this._port !== port) return;
    const reason = p?.error?.message || this._lastError()?.message || 'Native host disconnected';
    this.lastDisconnectReason = reason;
    if (this._answered) this._lost = true;
    this._dropPort();
    this._rejectAll(reason);
    this._emit('disconnect', { reason });
  }

  _rejectAll(reason) {
    const entries = [...this._pending.values()];
    this._pending.clear();
    for (const entry of entries) {
      this._clearTimeout(entry.timer);
      entry.reject(portClosed(reason));
    }
  }

  _emit(event, data) {
    for (const fn of this._listeners.get(event) ?? []) {
      try { fn(data); } catch (err) { console.error('[Passyble] event listener failed', err); }
    }
  }
}
