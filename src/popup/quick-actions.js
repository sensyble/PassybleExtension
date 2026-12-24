// Scan QR takes one screenshot of the visible tab (allowed by the toolbar click's `activeTab`); the image never leaves
// this page and is dropped at once. What the views hold lives in this page's memory only, never in extension storage.
import { ext } from '../shared/api.js';
import { icon } from '../shared/svg-icon.js';
import { t } from '../shared/i18n.js';
import { notesCounter } from './notes-counter.js';
import { friendlyError, MSG } from '../shared/messages.js';
import { mountPasswordOptions } from './password-options.js';
import { decodeQrImage } from '../shared/qr-decode.js';
import { answerFirst, askDiscard } from './form-keeper.js';
import { generatedList, momentText } from './generated-list.js';
import { matchLogins, newLoginFields, pickAuthenticator } from '../shared/otpauth.js';

/** The radio value of "New login for <site>" (login ids are UUIDs: never this). */
const NEW_LOGIN = 'passyble:new-login';
const MAX_NOTE = 20_000;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

const APP_DOWNLOAD_URL = 'https://www.passyble.com/download';

const PROBLEMS = {
  none: () => t('qaNoQr'),
  not_otp: () => t('qaNotAuthenticator'),
  migration: () => t('qaMigration'),
  hotp: () => t('qaHotp'),
  invalid: () => t('qaInvalidQr'),
};

export function mountQuickActions({ row, body, setHeading, call, request, tab, state, ensureUnlocked, showView, onClose, snack, copy, keeper, onSaveLogin = () => {},
  decode = (dataUrl) => decodeQrImage(dataUrl), canEdit = () => true }) {
  let open = null; // 'scan' | 'note' | 'generate' while a view is open
  let busy = false;
  let scanState = null;
  let generated = null;
  let recent = null; // "Recently generated" under the generator
  let answer = null; // the question of `offer`

  const button = (id, name, label, title, onclick) => el('button', { class: 'btn tonal qa-btn', type: 'button', id, title, onclick },
    icon(name, { size: 16 }), el('span', {}, label));
  const scanBtn = button('qa-scan', 'qr', t('qaScanQr'), t('qaScanQrTitle'), () => scan());
  const noteBtn = button('qa-note', 'note', t('qaNewNote'), t('qaNewNoteTitle'), () => note());
  const genBtn = button('qa-generate', 'dice', t('qaGenerate'), t('qaGenerateTitle'), () => generator());
  row.replaceChildren(scanBtn, noteBtn, genBtn);
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('qaGroupLabel'));

  function render({ visible = true } = {}) {
    const st = state() || {};
    scanBtn.hidden = !st.can_edit;
    noteBtn.hidden = !st.can_notes;
    row.hidden = !visible;
  }

  function clear() {
    answer?.(null);
    answer = null;
    if (open === 'note') keeper.pause();
    for (const input of body.querySelectorAll('input, textarea, output')) {
      if ('value' in input) input.value = '';
      input.textContent = '';
    }
    body.replaceChildren();
    open = null;
    busy = false;
    scanState = null;
    generated = null;
  }

  function close() {
    if (open === 'note') keeper.finish();
    clear();
    onClose();
  }

  /** Cancel, Back and Esc: a note with something in it asks first. */
  async function leave() {
    if (open === 'note' && keeper.dirty && !(await askDiscard(body.querySelector('.ed-actions')))) return;
    if (open) close();
  }

  function setBusy(btn, on) {
    busy = on;
    btn.disabled = on;
    if (on) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  }

  function footer(primaryLabel, onPrimary, { id }) {
    const primary = el('button', { class: 'btn primary', type: 'submit', id }, primaryLabel);
    const cancel = el('button', { class: 'btn', type: 'button', onclick: () => leave() }, t('commonCancel'));
    return { primary, bar: el('div', { class: 'ed-actions qa-actions' }, cancel, primary), onPrimary };
  }

  function mount(kind, heading, content, foot) {
    open = kind;
    setHeading(heading);
    const form = el('form', { class: 'ed qa-form', autocomplete: 'off', novalidate: true, onsubmit: (e) => { e.preventDefault(); if (open === 'note' && answerFirst()) return; if (!foot.primary.disabled) foot.onPrimary(foot.primary); } },
      el('div', { class: 'ed-scroll' }, el('div', { class: 'ed-body' }, content)), foot.bar);
    body.replaceChildren(form);
    showView();
  }

  /**
   * Unlocks before `kind` starts; false when it didn't. Windows Hello closes the popup: the background keeps the
   * action a minute, and the popup opened next goes on with it.
   */
  async function unlockedFor(kind) {
    if (!state()?.locked) return true;
    const later = (action) => request('popup.quick-later', { tabId: tab()?.id, action }).catch(() => {});
    later(kind);
    try {
      await ensureUnlocked();
      return true;
    } catch (err) {
      if (err?.code !== 'cancelled') snack(friendlyError(err));
      return false;
    } finally {
      later(null);
    }
  }

  async function scan() {
    if (busy || !(await unlockedFor('scan')) || busy) return;
    const current = tab();
    setBusy(scanBtn, true);
    let texts = null;
    try {
      // The visible tab of the popup's window, as an image only this page sees.
      let shot = await ext.tabs.captureVisibleTab(current.windowId, { format: 'png' });
      try { texts = await decode(shot); } finally { shot = null; }
    } catch {
      texts = null;
    } finally {
      setBusy(scanBtn, false);
    }
    if (!texts) { snack(t('editorCantReadPage')); return; }
    const found = pickAuthenticator(texts);
    if (!found.totp) {
      // Only the Passyble app reads this one: the vault in this browser says where to get it.
      const app = found.problem === 'migration' && state()?.browser;
      snack(PROBLEMS[found.problem](), app ? { action: t('welcomeDownload'), onAction: () => { ext.tabs.create({ url: APP_DOWNLOAD_URL }); } } : {});
      return;
    }
    showScan(found.totp);
  }

  function showScan(info) {
    const st = state() || {};
    const site = hostOf(st.url || tab()?.url || '');
    const logins = (Array.isArray(st.items) ? st.items : []).filter((i) => i && canEdit(i));
    const { candidates, preselect } = matchLogins(logins, info);
    const name = [info.issuer, info.account].filter(Boolean);
    const summary = el('div', { class: 'qa-found' },
      el('span', { class: 'avatar', 'aria-hidden': 'true' }, icon('qr', { size: 18 })),
      el('span', { class: 'item-text' },
        el('span', { class: 'title', id: 'qa-found-title' }, name[0] || t('qaUnnamedCode')),
        name[1] ? el('span', { class: 'sub', id: 'qa-found-account' }, name[1]) : null));
    const choice = el('p', { class: 'ed-note qa-hint', id: 'qa-hint', 'aria-live': 'polite' });
    const radio = (value, title, sub, extra = null) => {
      const input = el('input', { type: 'radio', name: 'qa-target', value, id: `qa-target-${value === NEW_LOGIN ? 'new' : value}` });
      input.addEventListener('change', update);
      return el('li', {}, el('label', { class: 'qa-option' }, input,
        el('span', { class: 'item-text' }, el('span', { class: 'title' }, title, extra), sub ? el('span', { class: 'sub' }, sub) : null)));
    };
    // "New login" first: it must not sit below a long list of logins.
    const options = [
      radio(NEW_LOGIN, t('qaNewLoginFor', site || t('qaThisSite')), info.account || null),
      ...candidates.map((i) => radio(i.id, i.title || t('popupUntitledLogin'), i.username || t('commonNoUsername'),
        i.has_totp ? el('span', { class: 'tag' }, t('qaHasTotp')) : null)),
    ];
    const list = el('ul', { class: 'qa-options', role: 'radiogroup', 'aria-labelledby': 'qa-add-to' }, options);
    const preset = preselect || (candidates.length ? null : NEW_LOGIN);
    const presetInput = [...list.querySelectorAll('input')].find((i) => i.value === preset);
    if (presetInput) presetInput.checked = true;
    const foot = footer(t('qaAddTotp'), (btn) => saveTotp(btn, info, site), { id: 'qa-save' });

    function selected() {
      return list.querySelector('input[name="qa-target"]:checked')?.value || null;
    }
    function update() {
      const value = selected();
      foot.primary.disabled = !value;
      const item = candidates.find((i) => i.id === value);
      choice.textContent = !value ? t('qaPickHint') : item?.has_totp ? t('qaReplacesTotp') : '';
    }
    mount('scan', t('qaAddTotpHeading'), [summary,
      el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', id: 'qa-add-to' }, t('qaAddTo')), list, choice)], foot);
    scanState = { candidates, selected };
    update();
    (list.querySelector('input:checked') || list.querySelector('input'))?.focus();
  }

  async function saveTotp(btn, info, site) {
    const target = scanState?.selected();
    if (!target || busy) return;
    setBusy(btn, true);
    const tabId = tab().id;
    try {
      if (target === NEW_LOGIN) {
        const fields = newLoginFields(info, site);
        const res = await call('popup.edit-save', { tabId, fields });
        snack(t('qaTotpSavedNew', res?.title || fields.title || site));
      } else {
        const item = scanState.candidates.find((i) => i.id === target);
        const res = await call('popup.totp-attach', { tabId, id: target, totp: info.uri });
        snack(t('qaTotpAdded', res?.title || item?.title || t('popupUntitledLogin')));
      }
      close();
    } catch (err) {
      if (err?.code === 'cancelled') { setBusy(btn, false); return; }
      snack(err?.code === 'invalid_params' ? t('editorTotpInvalid')
        : err?.code === 'not_supported' ? MSG.editNeedsUpdate : friendlyError(err, { context: 'edit' }));
      setBusy(btn, false);
    }
  }

  /** `values`: the note as it was left (form-keeper.js). */
  async function note(values = null, draftId = '') {
    if (busy || !(await unlockedFor('note'))) return false;
    const site = hostOf(state()?.url || tab()?.url || '');
    const title = el('input', { id: 'qa-note-title', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 256,
      placeholder: t('qaNoteUntitled'), 'aria-label': t('qaNoteTitle') });
    const text = el('textarea', { id: 'qa-note-text', class: 'qa-note', rows: 8, autocomplete: 'off', spellcheck: 'false',
      autocapitalize: 'off', maxlength: MAX_NOTE, placeholder: t('qaNoteTextPlaceholder'), 'aria-label': t('qaNoteText') });
    const suggest = el('button', { class: 'chip qa-suggest', type: 'button', id: 'qa-note-recovery',
      onclick: () => { title.value = site ? t('qaNoteRecoveryFor', site) : t('qaNoteRecovery'); text.focus(); } },
    icon('key', { size: 12 }), t('qaNoteRecovery'));
    const foot = footer(t('commonSave'), (btn) => saveNote(btn, title, text), { id: 'qa-note-save' });
    const update = () => { foot.primary.disabled = !text.value.trim(); };
    text.addEventListener('input', update);
    mount('note', t('qaNoteHeading'), [
      el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t('qaNoteTitle')),
        el('div', { class: 'ed-box' }, title), el('div', { class: 'qa-suggestions' }, suggest)),
      el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t('qaNoteText')), text, notesCounter(text)),
      el('p', { class: 'ed-note' }, t('qaNoteHint')),
    ], foot);
    keeper.start({ kind: 'note', root: body, read: () => ({ title: title.value, notes: text.value }) });
    if (values) {
      title.value = values.title || '';
      text.value = values.notes || '';
      text.dispatchEvent(new Event('input', { bubbles: true }));
      keeper.restored(draftId);
    }
    update();
    (values ? text : title).focus();
    return true;
  }

  async function saveNote(btn, titleEl, textEl) {
    if (busy || !textEl.value.trim()) return;
    setBusy(btn, true);
    try {
      await call('popup.note-create', { fields: { title: titleEl.value.trim() || t('qaNoteUntitled'), notes: textEl.value } });
      snack(t('qaNoteSaved'));
      close();
    } catch (err) {
      if (err?.code !== 'cancelled') snack(err?.code === 'not_supported' ? t('qaNoteNeedsUpdate') : friendlyError(err, { context: 'edit' }));
      setBusy(btn, false);
    }
  }

  async function generator() {
    if (busy) return;
    const out = el('output', { class: 'qa-password qa-mono', id: 'qa-password', 'aria-label': t('qaGeneratedLabel'), 'aria-live': 'polite' });
    // A plain request: generating never asks to unlock (locked, or no answer: generated here).
    const options = mountPasswordOptions({
      el, prefix: 'qa-gen', site: tab()?.url || '', regenerate: false, ask: (params) => request('popup.generate', params), alive: () => out.isConnected,
      onPassword: (got) => { generated = got; out.textContent = got.password; },
    });
    const again = el('button', { class: 'icon-btn', type: 'button', id: 'qa-regenerate', title: t('qaRegenerate'), 'aria-label': t('qaRegenerate'),
      onclick: () => options.make() }, icon('retry'));
    const copyBtn = el('button', { class: 'btn primary', type: 'submit', id: 'qa-copy' }, t('qaCopy'));
    const st = state() || {};
    const saveBtn = (st.supported === false ? st.can_add : st.can_edit)
      ? el('button', { class: 'btn', type: 'button', id: 'qa-save-login', onclick: () => { if (!busy && generated) saveGenerated(generated); } }, t('qaSaveAsLogin'))
      : el('button', { class: 'btn', type: 'button', onclick: () => leave() }, t('commonCancel'));
    await options.ready();
    recent = st.browser ? generatedList({ el, request, call, copy: (text) => copy(text, 'password', { generated: true }), failed,
      onSave: saveBtn.id ? onSaveLogin : null }) : null;
    mount('generate', t('qaGenerateHeading'), [
      el('div', { class: 'qa-generated' }, out, again),
      options.panel,
      el('p', { class: 'ed-note' }, t('qaGenerateHint')),
      recent?.el,
    ], { primary: copyBtn, bar: el('div', { class: 'ed-actions qa-actions' }, saveBtn, copyBtn), onPrimary: (btn) => copyPassword(btn) });
    recent?.load();
    await options.make();
    copyBtn.focus();
  }

  const failed = (err) => { if (err?.code !== 'cancelled') snack(friendlyError(err)); };

  /** An item with unsaved changes (`popup.draft-list`), before its editor opens: 'continue', 'discard', or null for back. */
  function offer(draft, heading) {
    return new Promise((resolve) => {
      const done = (value) => { const tell = answer; answer = null; tell?.(value); };
      const go = el('button', { class: 'btn primary', type: 'submit', id: 'qa-draft-continue' }, t('draftContinue'));
      const no = el('button', { class: 'btn danger', type: 'button', id: 'qa-draft-discard', onclick: () => done('discard') }, t('discardOk'));
      clear();
      mount('draft', heading, [el('div', {}, el('p', { class: 'ed-confirm-title' }, t('draftWaiting')), el('p', { class: 'muted' }, t('draftOffer', momentText(draft.changed_at))))],
        { primary: go, bar: el('div', { class: 'ed-actions qa-actions' }, no, go), onPrimary: () => done('continue') });
      answer = resolve;
      go.focus();
    });
  }

  function saveGenerated({ password, byAgent }) {
    if (byAgent) request('popup.generate-used', { password, tabId: tab()?.id }).catch(() => {});
    return onSaveLogin(password);
  }

  async function copyPassword(btn) {
    const got = generated;
    if (!got?.password || busy) return;
    setBusy(btn, true);
    try {
      if (got.byAgent) {
        try {
          await request('popup.generate-copy', { password: got.password, tabId: tab()?.id });
          snack(t('popupCopiedByAppPassword'));
          return;
        } catch { /* an older desktop app, or none: the browser's clipboard */ }
      }
      await copy(got.password, 'password', { generated: true });
    } finally {
      recent?.load();
      setBusy(btn, false);
    }
  }

  // Never leave a note, a scanned link or a password behind (popup closed or put in the back/forward cache).
  document.defaultView?.addEventListener('pagehide', clear);

  /** The More menu's entry or a keyboard shortcut (background/commands.js) for `kind`: the same as its button, also where the row is hidden. */
  function run(kind) {
    const st = state() || {};
    if (st.read_only) return Promise.resolve();
    if (kind === 'scan') {
      if (st.supported === false) { snack(t('editorCantReadPage')); return Promise.resolve(); }
      if (!st.can_edit) { snack(MSG.editNeedsUpdate); return Promise.resolve(); }
      return scan();
    }
    if (kind === 'note') {
      if (st.can_notes === false) { snack(t('qaNoteNeedsUpdate')); return Promise.resolve(); }
      return note();
    }
    if (kind === 'generate') return generator();
    return Promise.resolve();
  }

  return {
    render,
    run,
    get isOpen() { return open !== null; },
    clear,
    resume: (draft, draftId) => note(draft.values || {}, draftId),
    offer,
    back: leave,
  };
}
