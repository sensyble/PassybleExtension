// HTTP sign-in prompts (basic and digest auth). When a page or frame asks for a username and password the
// browser would show its own dialog for, Passyble looks up the logins of the challenger's origin and, if it
// has any, shows a small window listing them. Credentials go to the browser only after the user picks a login
// and clicks Sign in; the fill goes through the agent's `logins.fill`, so "Confirm each fill" (Windows Hello in
// the app, the master password in the browser vault) applies as for any fill.
//
// The browser's own dialog is used instead (the listener answers `{}`) when there is no matching login, when
// the same request is challenged again (the credentials were wrong), for proxies, when the window is closed,
// after 60 seconds, and in Safari (no blocking onAuthRequired there).
//
// Chrome, Edge, Opera: `webRequest` + `webRequestAuthProvider`, `asyncBlocking` with a callback.
// Firefox: `webRequest` + `webRequestBlocking` (Firefox/manifest.overrides.json), `blocking` with a Promise.
import { ErrorCode, PassError } from '../shared/errors.js';

export const HTTP_AUTH_TIMEOUT_MS = 60_000;
export const HTTP_AUTH_PAGE = 'src/http-auth/prompt.html';
const SCHEMES = new Set(['basic', 'digest']);
const TYPES = ['main_frame', 'sub_frame'];
const SEEN_TTL_MS = 10 * 60_000;
const SEEN_MAX = 500;
/** The page waits meanwhile, with nothing to see: an app that takes longer leaves it to the browser's dialog. */
export const LOOKUP_TIMEOUT_MS = 5000;
const MAX_ITEMS = 50;
const WINDOW_SIZE = { width: 380, height: 440 };

/** `scheme://host[:port]` of an http(s) URL (the port only when it isn't the default), else null. */
export function authOrigin(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  return u.origin;
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** True for a plain-http origin that isn't this computer: the password would cross the network unencrypted. */
export function isPlainHttp(origin) {
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && !LOOPBACK.test(u.hostname) && !u.hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Whether Passyble offers its prompt for a challenge, before any lookup. `seen` holds the request ids that
 * were challenged already. Answers `{ prompt: true, origin, insecure }` or `{ prompt: false, reason }`.
 */
export function decideAuth(details, { seen = new Map() } = {}) {
  if (!details || typeof details !== 'object') return { prompt: false, reason: 'invalid' };
  if (details.isProxy) return { prompt: false, reason: 'proxy' };
  if (seen.has(String(details.requestId))) return { prompt: false, reason: 'repeat' };
  if (typeof details.tabId !== 'number' || details.tabId < 0) return { prompt: false, reason: 'no_tab' };
  if (!TYPES.includes(details.type)) return { prompt: false, reason: 'type' };
  if (!SCHEMES.has(String(details.scheme || '').toLowerCase())) return { prompt: false, reason: 'scheme' };
  const origin = authOrigin(details.url);
  if (!origin) return { prompt: false, reason: 'url' };
  const host = details.challenger?.host;
  if (typeof host === 'string' && host && host.toLowerCase() !== new URL(origin).hostname.toLowerCase()) {
    return { prompt: false, reason: 'challenger' };
  }
  return { prompt: true, origin, insecure: isPlainHttp(origin) };
}

/** Forgets request ids older than SEEN_TTL_MS and keeps at most SEEN_MAX. */
export function pruneSeen(seen, now) {
  for (const [id, at] of seen) if (now - at > SEEN_TTL_MS) seen.delete(id);
  while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
}

function publicItems(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((i) => i && typeof i.id === 'string' && i.id).slice(0, MAX_ITEMS).map((i) => ({
    id: i.id.slice(0, 128),
    title: typeof i.title === 'string' ? i.title.slice(0, 256) : '',
    username: typeof i.username === 'string' ? i.username.slice(0, 256) : '',
  }));
}

/**
 * Wires the prompt. `api`: the extension API (`chrome` or `browser`). `agent(method, params, opts)` and
 * `withUnlock(fn, opts)` are background.js's. Returns the page handlers for the prompt page, and for tests
 * the listener and its state.
 */
export function createHttpAuth({
  api, agent, withUnlock, gecko = false, safari = false,
  now = () => Date.now(), timers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  token = () => crypto.randomUUID(),
}) {
  const seen = new Map(); // requestId -> when it was first challenged
  const pending = new Map(); // token -> prompt
  const enabled = !safari && typeof api?.webRequest?.onAuthRequired?.addListener === 'function';

  function finish(p, response, { close = true } = {}) {
    if (pending.get(p.token) !== p) return false;
    pending.delete(p.token);
    timers.clearTimeout(p.timer);
    for (const answer of p.waiters) {
      try { answer(response); } catch { /* the request is gone */ }
    }
    p.waiters = [];
    if (close) closeWindow(p.windowId);
    return true;
  }

  function closeWindow(windowId) {
    if (typeof windowId !== 'number') return;
    Promise.resolve().then(() => api.windows.remove(windowId)).catch(() => {});
  }

  function joinable(details, origin) {
    for (const p of pending.values()) if (p.tabId === details.tabId && p.origin === origin) return p;
    return null;
  }

  async function find(origin, { patient = false } = {}) {
    let timer = null;
    try {
      const asked = agent('logins.find', { url: `${origin}/` }, { automatic: true });
      const late = new Promise((_, reject) => {
        if (patient) return;
        timer = timers.setTimeout(() => reject(new PassError(ErrorCode.TIMEOUT, 'No answer in time')), LOOKUP_TIMEOUT_MS);
        timer?.unref?.(); // Node (tests) only
      });
      const res = await Promise.race([asked, late]);
      return { items: publicItems(res?.items), locked: res?.locked === true };
    } catch (err) {
      if (PassError.from(err).code === ErrorCode.LOCKED) return { items: [], locked: true };
      return null;
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
    }
  }

  async function openWindow(p) {
    let place = {};
    try {
      const tab = await api.tabs.get(p.tabId);
      const w = await api.windows.get(tab.windowId);
      place = {
        left: Math.round(w.left + Math.max(0, (w.width - WINDOW_SIZE.width) / 2)),
        top: Math.round(w.top + Math.max(0, Math.min(120, (w.height - WINDOW_SIZE.height) / 2))),
      };
    } catch { /* the browser places it */ }
    const url = api.runtime.getURL(`${HTTP_AUTH_PAGE}#${encodeURIComponent(p.token)}`);
    const win = await api.windows.create({ url, type: 'popup', focused: true, ...WINDOW_SIZE, ...place });
    if (typeof win?.id === 'number') p.windowId = win.id;
    // Closed before the id came back, or the prompt ended meanwhile.
    if (!pending.has(p.token)) closeWindow(p.windowId);
  }

  /** Resolves with the BlockingResponse: `{ authCredentials }` after a click on Sign in, else `{}`. */
  async function handle(details) {
    const at = now();
    pruneSeen(seen, at);
    const decision = decideAuth(details, { seen });
    if (details && details.requestId !== undefined) {
      if (decision.reason !== 'repeat') seen.set(String(details.requestId), at);
    }
    if (!decision.prompt) return {};
    const joined = joinable(details, decision.origin);
    if (joined) {
      joined.requestIds.push(String(details.requestId));
      return new Promise((resolve) => joined.waiters.push(resolve));
    }
    const found = await find(decision.origin);
    if (!found || (!found.items.length && !found.locked)) return {};
    const late = joinable(details, decision.origin); // another request of the tab asked during the lookup
    if (late) {
      late.requestIds.push(String(details.requestId));
      return new Promise((resolve) => late.waiters.push(resolve));
    }
    const left = HTTP_AUTH_TIMEOUT_MS - (now() - at);
    if (left <= 0) return {};
    return new Promise((resolve) => {
      const p = {
        token: token(), tabId: details.tabId, requestIds: [String(details.requestId)], url: decision.origin,
        origin: decision.origin, insecure: decision.insecure, items: found.items, locked: found.locked,
        waiters: [resolve], windowId: null, timer: null,
      };
      pending.set(p.token, p);
      p.timer = timers.setTimeout(() => finish(p, {}), left);
      p.timer?.unref?.(); // Node (tests) only
      openWindow(p).catch(() => finish(p, {}));
    });
  }

  function onAuthRequired(details, asyncCallback) {
    const answer = handle(details).catch(() => ({}));
    if (gecko) return answer;
    answer.then((res) => asyncCallback?.(res));
    return undefined;
  }

  if (enabled) {
    try {
      api.webRequest.onAuthRequired.addListener(onAuthRequired, { urls: ['http://*/*', 'https://*/*'], types: TYPES },
        [gecko ? 'blocking' : 'asyncBlocking']);
    } catch { /* an older browser without the permission or the extra info spec: its dialog stays */ }
    // A request that ends while its window is up (the tab navigated or closed) takes the window with it.
    api.webRequest.onErrorOccurred?.addListener?.((details) => {
      for (const p of pending.values()) if (p.requestIds.includes(String(details?.requestId))) finish(p, {});
    }, { urls: ['http://*/*', 'https://*/*'], types: TYPES });
    api.windows?.onRemoved?.addListener?.((windowId) => {
      for (const p of pending.values()) if (p.windowId === windowId) finish(p, {}, { close: false });
    });
  }

  function promptOf(msg) {
    const p = typeof msg?.token === 'string' ? pending.get(msg.token) : null;
    if (!p) throw new PassError(ErrorCode.NOT_FOUND, 'This sign-in request has ended');
    return p;
  }

  function view(p) {
    return {
      origin: p.origin, host: new URL(p.origin).host, insecure: p.insecure, locked: p.locked,
      items: p.locked && !p.items.length ? [] : p.items,
    };
  }

  const pageHandlers = {
    async 'httpauth.get'(msg) {
      return view(promptOf(msg));
    },

    /** The page pings while it is open, so a Chromium service worker isn't stopped with the request waiting. */
    async 'httpauth.ping'(msg) {
      promptOf(msg);
      return {};
    },

    async 'httpauth.browser'(msg) {
      const p = typeof msg?.token === 'string' ? pending.get(msg.token) : null;
      if (p) finish(p, {});
      return {};
    },

    async 'httpauth.unlock'(msg) {
      const p = promptOf(msg);
      await agent('unlock', {});
      if (!pending.has(p.token)) throw new PassError(ErrorCode.NOT_FOUND, 'This sign-in request has ended');
      const found = await find(p.origin, { patient: true });
      if (!found || found.locked) throw new PassError(ErrorCode.LOCKED, 'Vault is locked');
      p.items = found.items;
      p.locked = false;
      if (!p.items.length) {
        finish(p, {});
        return { ...view(p), ended: true };
      }
      return view(p);
    },

    /** The only way credentials reach the browser: the user picked a login and clicked Sign in. */
    async 'httpauth.sign-in'(msg) {
      const p = promptOf(msg);
      const id = typeof msg.id === 'string' ? msg.id : '';
      if (!p.items.some((i) => i.id === id)) throw new PassError(ErrorCode.INVALID_PARAMS, 'Not a login of this prompt');
      const res = await withUnlock(() => agent('logins.fill', { url: p.url, id }), { forItem: id });
      const username = typeof res?.username === 'string' ? res.username : '';
      const password = typeof res?.password === 'string' ? res.password : '';
      if (!password && !username) throw new PassError(ErrorCode.NOT_FOUND, 'This login has no username or password');
      if (!finish(p, { authCredentials: { username, password } })) {
        throw new PassError(ErrorCode.NOT_FOUND, 'This sign-in request has ended');
      }
      return { done: true };
    },
  };

  return { enabled, pageHandlers, onAuthRequired, handle, pending, seen };
}
