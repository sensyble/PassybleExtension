// The HTTP sign-in prompt (background/http-auth.js opens it in a small window). It lists the logins for the
// site that asked; the background hands the credentials to the browser only after a click on Sign in.
// Closing the window, Escape and "Use browser dialog" leave the request to the browser's own dialog.
import { ext } from '../shared/api.js';
import { applyI18n, t } from '../shared/i18n.js';
import { fillWordmark, hydrateIcons } from '../shared/svg-icon.js';
import { friendlyError } from '../shared/messages.js';

const PING_MS = 15_000;
const $ = (id) => document.getElementById(id);
const token = (() => {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return '';
  }
})();

let busy = false;
let ended = false;

async function send(type, payload = {}) {
  const res = await ext.runtime.sendMessage({ type, token, ...payload });
  if (res?.ok) return res.result;
  const err = new Error(res?.error?.message || 'No response');
  err.code = res?.error?.code || 'internal';
  if (res?.error?.reason) err.reason = res.error.reason;
  throw err;
}

function close() {
  ended = true;
  try { window.close(); } catch { /* not a window of ours */ }
}

function setBusy(on) {
  busy = on;
  // "Use browser dialog" stays: the way out when the app doesn't come back.
  for (const b of document.querySelectorAll('button')) b.disabled = on && b.id !== 'use-browser';
  $('main').setAttribute('aria-busy', String(on));
}

function showError(err) {
  $('msg').textContent = err ? friendlyError(err) : '';
}

function loginRow(item, index) {
  const label = document.createElement('label');
  label.className = 'login';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'login';
  input.value = item.id;
  input.checked = index === 0;
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = (Array.from((item.title || item.username || '?').trim())[0] || '?').toUpperCase();
  const text = document.createElement('span');
  text.className = 'text';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = item.title || item.username;
  const user = document.createElement('span');
  user.className = 'user';
  user.textContent = item.username || t('commonNoUsername');
  text.append(name, user);
  label.append(input, avatar, text);
  return label;
}

export function render(view) {
  $('host').textContent = view.host || '';
  $('insecure').hidden = !view.insecure;
  const items = Array.isArray(view.items) ? view.items : [];
  const locked = !items.length && view.locked;
  $('list').replaceChildren(...items.map(loginRow));
  $('logins').hidden = !items.length;
  $('sign-in').hidden = !items.length;
  $('locked').hidden = !locked;
  $('unlock').hidden = !locked;
  $('lead').hidden = locked;
  $('main').setAttribute('aria-busy', 'false');
  const first = locked ? $('unlock') : document.querySelector('input[name="login"]:checked');
  first?.focus();
}

async function useBrowser() {
  if (ended) return;
  try { await send('httpauth.browser'); } catch { /* ended already */ }
  close();
}

async function signIn(event) {
  event.preventDefault();
  if (busy || ended) return;
  const id = document.querySelector('input[name="login"]:checked')?.value;
  if (!id) return;
  showError(null);
  setBusy(true);
  try {
    await send('httpauth.sign-in', { id });
    close();
  } catch (err) {
    setBusy(false);
    showError(err);
  }
}

async function unlock() {
  if (busy || ended) return;
  showError(null);
  setBusy(true);
  try {
    const view = await send('httpauth.unlock');
    if (view?.ended) return close();
    setBusy(false);
    render(view);
  } catch (err) {
    setBusy(false);
    showError(err);
  }
}

async function start() {
  applyI18n();
  fillWordmark($('logo'));
  hydrateIcons(document);
  $('form').addEventListener('submit', signIn);
  $('unlock').addEventListener('click', unlock);
  $('use-browser').addEventListener('click', useBrowser);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      useBrowser();
    }
  });
  try {
    render(await send('httpauth.get'));
  } catch {
    return close();
  }
  const timer = setInterval(() => {
    if (ended) return clearInterval(timer);
    send('httpauth.ping').catch(() => close());
  }, PING_MS);
  timer?.unref?.(); // Node (tests) only
}

if (globalThis.document && !globalThis.__passHttpAuthNoStart) start();
