// Items other than logins in the popup. The vault in this browser edits notes, cards and identities here too.
// The typed kinds in the popup (SSH key, API credential, bank account, passport, driver's license, Wi-Fi
// network, software license, crypto wallet): the detail view, the type picker and, for the vault in this
// browser, the editor. Secret fields stay masked until Show; a value shown, the Wi-Fi QR code and the
// editor's form live in this view's DOM only and are dropped when it closes. Copy goes through the app (or
// the vault in this browser), which clears the clipboard after 45 s.
import { t, tp } from '../shared/i18n.js';
import { icon } from '../shared/svg-icon.js';
import { friendlyError } from '../shared/messages.js';
import { fetchAttachment, formatSize, safeFileName } from '../shared/attachments.js';
import { answerFirst, askConflict, askDiscard } from './form-keeper.js';
import { formMessage } from './form-message.js';
import { validCardNumber } from '../shared/card-rules.js';
import {
  EDITOR_KINDS, badYear, choices, detailRows, editorHeading, formValues, kindIcon, kindLabel, namedByField, namingField, sshErrorKey, titleHint,
  typedEdit, typedForm, urlLabel,
} from '../shared/item-types.js';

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

const SVG_NS = 'http://www.w3.org/2000/svg';

function iconButton(name, label, onclick, extra = {}) {
  return el('button', { class: 'icon-btn', type: 'button', title: label, 'aria-label': label, onclick, ...extra }, icon(name, { size: 16 }));
}

/**
 * `call(type, payload)`: a background request (unlock handled). `copyText(text, { secret })`: the browser's
 * clipboard: true when it will be cleared, false when not, null when the copy failed (already reported). `canEdit()`: the vault in this browser (only it edits here).
 * `onChanged()`: an item was saved or deleted.
 */
export function mountItemViewer({ body, setHeading, call, showView, onClose, snack, copyText, keeper, canEdit = () => false, onChanged = () => {},
  canFiles = () => false, inBrowser = () => false, offerDraft = async () => false }) {
  let current = null; // { mode: 'detail' | 'edit' | 'pick', entry?, item? } on screen
  let seq = 0;        // the latest open wins; Close calls off one still on its way
  const shownSecrets = new Set(); // what hides each value or QR code on screen again

  const report = (err) => {
    if (err?.code === 'cancelled') return;
    snack(friendlyError(err));
  };

  function clear() {
    if (current?.mode === 'edit') keeper.pause();
    current = null;
    seq++;
    cancelDownloads();
    shownSecrets.clear();
    body.replaceChildren();
  }

  /** The unlock form stands in for this view: nothing shown stays behind it, a form being filled in does. */
  function mask() {
    for (const hide of [...shownSecrets]) hide();
  }

  function close() {
    if (current?.mode === 'edit') keeper.finish();
    clear();
    onClose();
  }

  /** Cancel, Back and Esc: a changed form asks first. */
  async function leave(then = close) {
    const opened = current;
    if (opened?.mode === 'edit') {
      if (answerFirst({ choice: true })) return;
      if (keeper.dirty && !(await askDiscard(body.querySelector('.ed-actions')))) return;
      if (current !== opened) return;
      keeper.finish();
    }
    then();
  }

  // ---- Detail view --------------------------------------------------------------------------------

  async function open(entry) {
    const mine = ++seq;
    let item;
    try {
      // A login has no typed detail: only its files show here (the title and file count come from the list).
      item = entry.kind === 'login'
        ? { id: entry.id, kind: 'login', title: entry.title, urls: [], fields: [], attachments: Number(entry.attachments) || 0 }
        : await call('popup.item-get', { id: entry.id });
    } catch (err) {
      if (mine === seq) report(err);
      return;
    }
    if (mine !== seq) return;
    current = { mode: 'detail', entry, item };
    renderDetail(item);
    showView();
  }

  function renderDetail(item) {
    const kind = item.kind;
    setHeading(item.title || t('popupUntitled'));
    const head = kind === 'login' ? null : el('div', { class: 'ti-kind' }, el('span', { class: 'avatar' }, icon(kindIcon(kind))), el('span', {}, kindLabel(kind)));
    const rows = detailRows(kind, item.fields, item.detail).map((r) => detailRow(item, r));
    const urls = (Array.isArray(item.urls) ? item.urls : []).filter((u) => typeof u === 'string' && u);
    const urlName = urlLabel(kind);
    if (urlName && kind !== 'login') for (const url of urls) rows.push(plainRow(urlName, url, { mono: false }));
    if (typeof item.notes === 'string' && item.notes) {
      rows.push(el('div', { class: 'ti-row ti-notes' }, el('span', { class: 'ed-label' }, t('editorNotes')),
        el('pre', { class: 'note-text ti-notes-text', tabindex: 0 }, item.notes)));
    }
    const files = Array.isArray(item.attachments) ? item.attachments.length : Number(item.attachments) || 0;
    const extras = [];
    if (files > 0) {
      extras.push(el('p', { class: 'muted small ti-files', id: 'ti-files' }, icon('fileText', { size: 14 }), tp('typedAttachments', files)));
      if (canFiles()) extras.push(filesBox(item));
      else extras.push(el('p', { class: 'muted small ti-in-app', id: 'ti-files-note' }, t(inBrowser() ? 'typedFilesBrowserNote' : 'typedFilesOldApp')));
    }
    const qr = kind === 'wifi' ? el('div', { class: 'ti-qr', id: 'ti-qr' }) : null;
    if (qr) qr.append(qrButton(item, qr));
    const edit = canEdit()
      ? el('button', { class: 'btn primary', type: 'button', id: 'ti-edit', onclick: () => openEditor(item.kind, item.id) }, icon('edit'), t('popupEdit'))
      : null;
    const note = canEdit() || kind === 'login' ? null : el('p', { class: 'muted small ti-in-app' }, t('typedEditInApp'));
    const closeBtn = el('button', { class: 'btn', type: 'button', id: 'ti-close', onclick: () => close() }, t('commonClose'));
    body.replaceChildren(
      el('div', { class: 'ti-scroll' }, head, el('div', { class: 'ti-rows' }, rows), qr, ...extras, note),
      el('div', { class: 'ed-actions' }, closeBtn, edit),
    );
  }

  function qrButton(item, box) {
    return el('button', { class: 'btn', type: 'button', id: 'ti-show-qr', onclick: () => showQr(item, box) }, icon('qr'), el('span', {}, t('typedShowQr')));
  }

  // ---- Files (the Passyble app only; view and download) ---------------------------------------------

  const downloads = new Set(); // { cancelled } of each download on its way
  function cancelDownloads() {
    for (const d of downloads) d.cancelled = true;
    downloads.clear();
  }

  function filesBox(item) {
    const box = el('div', { class: 'ti-files-box', id: 'ti-files-box' });
    const show = el('button', { class: 'btn', type: 'button', id: 'ti-files-show', onclick: () => loadFiles(item, box) }, t('typedFilesShow'));
    box.append(show);
    return box;
  }

  async function loadFiles(item, box) {
    const mine = seq;
    const button = box.querySelector('#ti-files-show');
    if (button) button.disabled = true; // the app may be asking: a second click would ask again
    let res;
    try {
      res = await call('popup.attachments', { id: item.id });
    } catch (err) {
      if (button) button.disabled = false;
      if (mine === seq) report(err);
      return;
    }
    if (mine !== seq) return;
    const list = Array.isArray(res?.attachments) ? res.attachments : [];
    box.replaceChildren(el('span', { class: 'ed-label' }, t('typedFilesTitle')),
      list.length ? el('ul', { class: 'ti-file-list', id: 'ti-file-list' }, list.map((f) => fileRow(item, f))) : el('p', { class: 'muted small' }, t('typedFilesNone')));
  }

  function fileRow(item, file) {
    const status = el('span', { class: 'muted small ti-file-status', role: 'status' });
    const retry = el('button', { class: 'btn small', type: 'button', hidden: true, 'data-act': 'retry' }, t('typedFileRetry'));
    const button = el('button', { class: 'btn small', type: 'button', title: t('typedFileDownloadOf', file.name), 'aria-label': t('typedFileDownloadOf', file.name),
      'data-act': 'download', onclick: () => start() }, icon('download', { size: 14 }), t('typedFileDownload'));
    let busy = false;
    async function start() {
      if (busy) return;
      busy = true;
      retry.hidden = true;
      button.disabled = true;
      const run = { cancelled: false };
      downloads.add(run);
      try {
        const { parts } = await fetchAttachment({
          size: file.size,
          read: (offset, length) => call('popup.attachment-read', { id: item.id, file: file.id, offset, length }),
          onProgress: (done, total) => { status.textContent = t('typedFileProgress', String(total ? Math.floor((done / total) * 100) : 100)); },
          isCancelled: () => run.cancelled,
        });
        if (run.cancelled) return;
        save(parts, file.name);
        status.textContent = t('typedFileDone', file.name);
        snack(t('typedFileDone', file.name));
      } catch (err) {
        if (run.cancelled || err?.code === 'cancelled') return;
        if (err?.notAvailable) {
          status.textContent = t('typedFileUnavailable');
          retry.hidden = false;
        } else if (err?.corrupt) {
          status.textContent = t('typedFileBad');
          retry.hidden = false;
        } else {
          status.textContent = '';
          report(err);
        }
      } finally {
        downloads.delete(run);
        busy = false;
        button.disabled = false;
      }
    }
    retry.addEventListener('click', start);
    return el('li', { class: 'ti-file', 'data-id': file.id },
      el('span', { class: 'ti-file-name' }, el('span', { class: 'ti-value' }, file.name || ''), el('span', { class: 'muted small' }, formatSize(file.size))),
      button, retry, status);
  }

  // No `downloads` permission (it adds a Chrome permission warning): an extension page saves a Blob through a link click.
  // The bytes are dropped with the link a moment later.
  function save(parts, name) {
    const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = safeFileName(name);
    a.hidden = true;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function plainRow(label, value, { mono }) {
    return el('div', { class: 'ti-row' },
      el('span', { class: 'ed-label' }, label),
      el('div', { class: 'ti-value-line' },
        el('span', { class: `ti-value${mono ? ' mono' : ''}` }, value),
        iconButton('copy', t('typedCopy', label), async () => {
          if ((await copyText(value, { secret: false })) !== null) snack(t('typedCopied', label));
        })));
  }

  function detailRow(item, row) {
    if (!row.secret) return plainRow(row.label, row.value, row);
    const value = el('span', { class: 'ti-value mono masked', 'data-field': row.key }, row.mask);
    let shown = null;
    const hide = () => {
      shown = null;
      value.textContent = row.mask;
      value.classList.add('masked');
      setToggle(false);
      shownSecrets.delete(hide);
    };
    const toggle = iconButton('eye', t('typedShow', row.label), async () => {
      if (shown !== null) { hide(); return; }
      try {
        const res = await call('popup.item-reveal', { id: item.id, field: row.key });
        if (current?.item !== item) return;
        shown = String(res?.value ?? '');
        value.textContent = shown;
        value.classList.remove('masked');
        setToggle(true);
        shownSecrets.add(hide);
      } catch (err) {
        report(err);
      }
    });
    const setToggle = (on) => {
      const label = t(on ? 'typedHide' : 'typedShow', row.label);
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
      toggle.replaceChildren(icon(on ? 'eyeOff' : 'eye', { size: 16 }));
    };
    const copyBtn = iconButton('copy', t('typedCopy', row.label), () => copySecret(item, row));
    return el('div', { class: 'ti-row' }, el('span', { class: 'ed-label' }, row.label),
      el('div', { class: 'ti-value-line' }, value, toggle, copyBtn));
  }

  async function copySecret(item, row) {
    try {
      const res = await call('popup.item-reveal', { id: item.id, field: row.key, copy: true, label: row.label });
      if (res?.copied === true) { snack(t('typedCopiedClears', row.label)); return; }
      if (typeof res?.value === 'string') await copyWithNotice(res.value, row.label);
    } catch (err) {
      // An app that can't copy: the value comes here and goes through the browser's clipboard.
      if (err?.code === 'not_supported') {
        try {
          const res = await call('popup.item-reveal', { id: item.id, field: row.key });
          await copyWithNotice(String(res?.value ?? ''), row.label);
        } catch (again) {
          report(again);
        }
        return;
      }
      report(err);
    }
  }

  async function copyWithNotice(value, label) {
    const clears = await copyText(value, { secret: true });
    if (clears !== null) snack(t(clears ? 'typedCopiedClears' : 'typedCopied', label));
  }

  async function showQr(item, box) {
    let qr;
    try {
      qr = await call('popup.wifi-qr', { id: item.id });
    } catch (err) {
      report(err);
      return;
    }
    if (current?.item !== item || !qr?.path || !qr.size) return;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${qr.size} ${qr.size}`);
    svg.setAttribute('class', 'ti-qr-code');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', t('typedQrTitle', qr.ssid || ''));
    svg.setAttribute('shape-rendering', 'crispEdges');
    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('width', String(qr.size));
    bg.setAttribute('height', String(qr.size));
    bg.setAttribute('fill', '#ffffff');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', qr.path);
    path.setAttribute('fill', '#000000');
    svg.append(bg, path);
    box.replaceChildren(el('p', { class: 'ti-qr-title' }, t('typedQrTitle', qr.ssid || '')), svg, el('p', { class: 'muted small' }, t('typedQrHint')));
    const hide = () => { box.replaceChildren(qrButton(item, box)); shownSecrets.delete(hide); };
    shownSecrets.add(hide);
  }

  // ---- Type picker (the vault in this browser) -----------------------------------------------------

  function openPicker() {
    seq++;
    current = { mode: 'pick' };
    setHeading(t('typedNewItem'));
    const list = el('ul', { class: 'list ti-picker', id: 'ti-picker', 'aria-label': t('typedChooseType') },
      EDITOR_KINDS.map((kind) => el('li', { class: 'item' },
        el('button', { class: 'item-main', type: 'button', 'data-kind': kind, onclick: () => openEditor(kind, null) },
          el('span', { class: 'avatar' }, icon(kindIcon(kind))),
          el('span', { class: 'item-text' }, el('span', { class: 'title' }, kindLabel(kind)))))));
    body.replaceChildren(el('div', { class: 'ti-scroll' }, el('p', { class: 'muted ti-lead' }, t('typedChooseType')), list),
      el('div', { class: 'ed-actions' }, el('button', { class: 'btn', type: 'button', onclick: () => close() }, t('commonCancel'))));
    showView();
    const kinds = [...list.querySelectorAll('button')];
    list.addEventListener('keydown', (e) => {
      const at = kinds.indexOf(document.activeElement);
      const to = { ArrowDown: (at + 1) % kinds.length, ArrowUp: at <= 0 ? kinds.length - 1 : at - 1, Home: 0, End: kinds.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      kinds[to].focus();
    });
    kinds[0]?.focus();
  }

  // ---- Editor (the vault in this browser) ---------------------------------------------------------

  /**
   * `values`: the form as it was left (form-keeper.js). `kept`: `{ draft, item }` from the vault's drafts. Whether the form is on screen.
   * `offerDraft(id)`: true when the user went on with unsaved changes of the item, or went back.
   */
  async function openEditor(kind, id, values = null, kept = null) {
    if (id && !values && !kept && await offerDraft(id)) return false;
    const mine = ++seq;
    let item = kept?.item ?? null;
    if (id && !item) {
      try {
        item = await call('popup.typed-get', { id });
      } catch (err) {
        if (mine === seq) report(err);
        return false;
      }
      if (mine !== seq) return false;
    }
    if (item) kind = item.kind;
    // Opened from its details, Cancel goes back there; from a list, back to the list.
    current = { mode: 'edit', kind, item, back: current?.mode === 'detail' };
    const put = renderEditor(kind, item, values);
    showView();
    if (kept) {
      const { values: merged, conflicts } = await keeper.merge(kept.draft);
      if (mine !== seq) return false;
      put(merged, kept.draft.id);
      if (conflicts.length) {
        const labels = { title: t('editorTitle'), notes: t('editorNotes'), ...Object.fromEntries(typedForm(kind).map((f) => [`f:${f.key}`, t(f.label)])) };
        askConflict(body.querySelector('.ed-actions'), conflicts.map((c) => labels[c] || c))
          .then((own) => { if (own && mine === seq) put(Object.fromEntries(conflicts.map((c) => [c, kept.draft.mine[c] ?? '']))); });
      }
    }
    return true;
  }

  function input(f, value) {
    const id = `ti-f-${f.key.replace(/[^a-z0-9]/g, '-')}`;
    if (f.type === 'check') {
      return el('label', { class: 'ti-check' }, el('input', { type: 'checkbox', id, 'data-key': f.key, checked: value === true }),
        el('span', {}, t(f.label)));
    }
    let control;
    if (f.type === 'select') {
      control = el('select', { id, 'data-key': f.key, 'aria-label': t(f.label) },
        choices(f, value).map(([v, text]) => el('option', { value: v, selected: v === value }, text)));
    } else if (f.type === 'area' || f.type === 'secret_area') {
      control = el('textarea', { id, 'data-key': f.key, rows: f.key === 'ssh_key.private_key' ? 5 : 3, spellcheck: 'false',
        autocomplete: 'off', 'aria-label': t(f.label), readonly: !!f.readonly, class: f.mono ? 'qa-mono ti-mono' : null });
      control.value = String(value ?? '');
    } else {
      const type = f.type === 'secret' ? 'password' : f.type === 'date' ? 'date' : f.type === 'email' ? 'email' : f.type === 'url' ? 'url' : f.type === 'tel' ? 'tel' : 'text';
      control = el('input', { id, 'data-key': f.key, type, autocomplete: 'off', spellcheck: 'false', 'aria-label': t(f.label),
        class: f.mono ? 'ti-mono' : null, inputmode: f.digits ? 'numeric' : null, placeholder: f.placeholder ? t(f.placeholder) : null });
      control.value = String(value ?? '');
    }
    const parts = [el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t(f.label))];
    if (control.tagName === 'TEXTAREA') parts.push(control);
    else if (f.type === 'secret') {
      const eye = iconButton('eye', t('commonShowPassword'), () => {
        const show = control.type === 'password';
        control.type = show ? 'text' : 'password';
        eye.replaceChildren(icon(show ? 'eyeOff' : 'eye', { size: 16 }));
        eye.title = t(show ? 'commonHidePassword' : 'commonShowPassword');
        eye.setAttribute('aria-label', eye.title);
      });
      parts.push(el('div', { class: 'ed-box' }, control, eye));
    } else parts.push(el('div', { class: 'ed-box' }, control));
    if (f.hint) parts.push(el('span', { class: 'muted small' }, t(f.hint)));
    if (f.key === 'card.number') parts.push(numberHint(control));
    return el('div', { class: 'ed-field' }, ...parts);
  }

  /** Said once the field is left, gone as soon as the number is right; the card can be saved either way (a gift card, a test number). */
  function numberHint(control) {
    const hint = el('span', { class: 'muted small', id: `${control.id}-hint`, role: 'status' });
    control.setAttribute('aria-describedby', hint.id);
    const right = () => !control.value.trim() || !!validCardNumber(control.value.trim());
    control.addEventListener('change', () => { hint.textContent = right() ? '' : t('typedCardNumberHint'); });
    control.addEventListener('input', () => { if (right()) hint.textContent = ''; });
    return hint;
  }

  /** Returns `put(values, draftId)`, which puts kept values into the form. */
  function renderEditor(kind, item, kept) {
    const { back } = current;
    setHeading(editorHeading(kind, !!item));
    const values = formValues(item, kind);
    const title = el('input', { id: 'ti-title', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 500,
      placeholder: titleHint(kind), 'aria-label': t('editorTitle') });
    title.value = item?.title || '';
    const fields = typedForm(kind).flatMap((f) => [f.group ? el('h3', { class: 'section-title ti-group' }, t(f.group)) : null, input(f, values[f.key])].filter(Boolean));
    const passphrase = kind === 'ssh_key'
      ? el('div', { class: 'ed-field', id: 'ti-passphrase-field', hidden: true },
        el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t('typedSshPassphrase')),
        el('div', { class: 'ed-box' }, el('input', { id: 'ti-passphrase', type: 'password', autocomplete: 'off', 'aria-label': t('typedSshPassphrase') })))
      : null;
    const notes = el('textarea', { id: 'ti-notes', rows: 3, spellcheck: 'false', maxlength: 20000, 'aria-label': t('editorNotes') });
    notes.value = item?.notes || '';
    const msg = formMessage('ti-msg');
    const form = el('form', { class: 'ed', id: 'ti-form', novalidate: true, onsubmit: (e) => { e.preventDefault(); save(); }, oninput: msg.clear },
      el('div', { class: 'ed-scroll' }, el('div', { class: 'ed-body' },
        el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t('editorTitle')), el('div', { class: 'ed-box' }, title)),
        ...fields, passphrase,
        el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', 'aria-hidden': 'true' }, t('editorNotes')), notes),
        item?.id ? el('button', { class: 'btn ghost danger ti-delete', type: 'button', id: 'ti-delete', onclick: (e) => remove(e.currentTarget) }, icon('trash'), t('typedDelete')) : null)),
      msg.node,
      el('div', { class: 'ed-actions' },
        el('button', { class: 'btn', type: 'button', id: 'ti-cancel', onclick: () => leave(() => (item?.id && back ? open({ id: item.id }) : close())) }, t('commonCancel')),
        el('button', { class: 'btn primary', type: 'submit', id: 'ti-save' }, t('commonSave'))));
    body.replaceChildren(form);
    (item ? title : fields.find((n) => n.matches('.ed-field'))?.querySelector('input, textarea, select') || title).focus?.();

    function read() {
      const out = {};
      for (const f of typedForm(kind)) {
        const node = form.querySelector(`[data-key="${f.key}"]`);
        out[f.key] = f.type === 'check' ? !!node?.checked : String(node?.value ?? '');
      }
      return out;
    }

    const blank = JSON.stringify(Object.fromEntries(typedForm(kind).map((f) => [f.key, item ? '' : read()[f.key]])));
    keeper.start({ kind: 'typed', id: item?.id ?? null, about: { itemKind: kind }, root: body,
      read: () => ({ title: title.value, notes: notes.value, ...Object.fromEntries(Object.entries(read()).map(([k, v]) => [`f:${k}`, v])) }) });
    function put(was, draftId) {
      if (typeof was.title === 'string') title.value = was.title;
      if (typeof was.notes === 'string') notes.value = was.notes;
      for (const node of form.querySelectorAll('[data-key]')) {
        const value = was[`f:${node.dataset.key}`];
        if (value === undefined) continue;
        if (node.type === 'checkbox') node.checked = value === true;
        else node.value = String(value);
      }
      if (draftId !== undefined) keeper.restored(draftId);
    }
    if (kept) put(kept, '');

    async function save() {
      if (answerFirst()) return;
      const now = read();
      const at = (key) => form.querySelector(`[data-key="${key}"]`);
      if (!title.value.trim() && !namedByField(kind, now)) {
        // Some kinds are named by a field of their own (a card by its number): either will do.
        const naming = namingField(kind);
        const label = naming && t(typedForm(kind).find((f) => f.key === naming).label);
        const empty = !notes.value.trim() && JSON.stringify(now) === blank;
        msg.show(!naming ? t('typedTitleNeeded') : empty ? t('typedFillOne') : t('typedFillNamed', t('editorTitle'), label), naming ? at(naming) : title);
        return;
      }
      if (badYear(kind, now)) { msg.show(t('typedYearDigits'), at('card.expiry_year')); return; }
      const edit = typedEdit(item, kind, now, { title: title.value, notes: notes.value });
      const pass = form.querySelector('#ti-passphrase');
      if (pass?.value) edit.passphrase = pass.value;
      const saveBtn = form.querySelector('#ti-save');
      saveBtn.disabled = true;
      let res;
      try {
        res = await call('popup.typed-save', { edit });
      } catch (err) {
        saveBtn.disabled = false;
        const ssh = sshErrorKey(err?.message);
        if (ssh) {
          msg.show(t(ssh));
          if (passphrase && ssh !== 'typedSshInvalid') { passphrase.hidden = false; pass?.focus(); }
          return;
        }
        if (/^title$/.test(String(err?.message || ''))) { msg.show(t('typedTitleNeeded'), title); return; }
        if (err?.code !== 'cancelled') msg.show(friendlyError(err));
        return;
      }
      if (pass) pass.value = '';
      keeper.finish();
      snack(t('editorSaved'));
      onChanged();
      open({ id: res?.id || item?.id });
    }

    async function remove(button) {
      button.disabled = true;
      try {
        await call('popup.typed-delete', { id: item.id });
      } catch (err) {
        button.disabled = false;
        report(err);
        return;
      }
      onChanged();
      close();
      snack(t('popupDeleted', item.title || kindLabel(kind)), { action: t('commonUndo'), onAction: () => undo(item.id) });
    }

    async function undo(id) {
      try {
        await call('popup.trash-restore', { id });
      } catch (err) {
        report(err);
        return;
      }
      onChanged();
      snack(t('popupRestored'));
    }

    return put;
  }

  // Never leave a shown secret or a form behind (popup closed or put in the back/forward cache).
  document.defaultView?.addEventListener('pagehide', clear);

  return {
    open,
    /** Reads the item on screen again; what was typed in its form is dropped (the person chose that). */
    reload() {
      const { mode, entry, item } = current;
      if (mode !== 'edit') return open(entry);
      keeper.finish();
      return openEditor(item.kind, item.id);
    },
    openPicker,
    openEditor,
    resume: (draft) => (EDITOR_KINDS.includes(draft.itemKind) ? openEditor(draft.itemKind, draft.id, draft.values || {}) : false),
    /** Opens an unsaved item from the vault's drafts: `{ draft, item }` of `popup.draft-open`. */
    continueDraft: (kept) => (EDITOR_KINDS.includes(kept.draft.kind) ? openEditor(kept.draft.kind, kept.item?.id ?? null, null, kept) : false),
    close: () => leave(),
    clear,
    mask,
    get isOpen() { return current !== null; },
    get mode() { return current?.mode ?? null; },
  };
}
