// "Recently generated" under the popup's generator: passwords that were copied or filled and maybe never saved, from the
// vault in this browser (background/local/kept.js). The list never has a password; one is fetched to show, copy or save it.
import { icon } from '../shared/svg-icon.js';
import { messageLocale, t } from '../shared/i18n.js';
import { askInstead } from './form-keeper.js';

const DOTS = '\u2022'.repeat(12);

export const momentText = (at) => new Intl.DateTimeFormat(messageLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(at);

/**
 * `call(type, payload)`: a message that may unlock first. `onSave(password, site)`: a new login with it. `{ el, load }`; hidden
 * while there is nothing to show.
 */
export function generatedList({ el, request, call, copy, onSave, failed }) {
  const rows = el('ul', { class: 'gen-list', id: 'gen-list' });
  const clear = el('button', { class: 'btn ghost', type: 'button', id: 'gen-clear', onclick: () => clearAll() }, t('generatedClear'));
  const root = el('section', { class: 'gen-recent', id: 'gen-recent', hidden: true, 'aria-labelledby': 'gen-recent-title' },
    el('div', { class: 'gen-head' }, el('h3', { class: 'section-title', id: 'gen-recent-title' }, t('generatedTitle')), clear),
    el('p', { class: 'ed-note' }, t('generatedHint')), rows);
  let seq = 0;

  async function load() {
    const mine = ++seq;
    const res = await request('popup.generated-list').catch(() => null);
    if (mine !== seq) return;
    const entries = Array.isArray(res?.generated) ? res.generated : [];
    root.hidden = !entries.length;
    rows.replaceChildren(...entries.map(row));
  }

  const passwordOf = async (id) => String((await call('popup.generated-password', { id })).password ?? '');

  function row(entry) {
    const from = entry.site || t('generatedNoSite');
    const secret = el('span', { class: 'gen-secret qa-mono masked' }, DOTS);
    let shown = false;
    const attempt = (fn) => async () => { try { await fn(); } catch (err) { failed(err); } };
    const button = (name, key, onclick) => {
      const label = t(key, from);
      return el('button', { class: 'icon-btn', type: 'button', title: label, 'aria-label': label, onclick }, icon(name, { size: 16 }));
    };
    const eye = button('eye', 'generatedShow', attempt(async () => {
      const text = shown ? DOTS : await passwordOf(entry.id);
      if (!eye.isConnected) return;
      shown = !shown;
      secret.textContent = text;
      secret.classList.toggle('masked', !shown);
      eye.title = t(shown ? 'generatedHide' : 'generatedShow', from);
      eye.setAttribute('aria-label', eye.title);
      eye.replaceChildren(icon(shown ? 'eyeOff' : 'eye', { size: 16 }));
    }));
    const copyBtn = button('copy', 'generatedCopy', attempt(async () => { await copy(await passwordOf(entry.id)); }));
    const remove = button('trash', 'generatedDelete', attempt(async () => { await call('popup.generated-delete', { id: entry.id }); await load(); }));
    return el('li', { class: 'gen-row', 'data-id': entry.id },
      el('div', { class: 'gen-line' }, secret, eye, copyBtn, remove),
      el('div', { class: 'gen-meta' }, el('span', { class: 'muted small' }, [from, momentText(entry.at)].join(' \u00b7 ')),
        entry.saved_in
          ? el('span', { class: 'muted small gen-saved' }, t('generatedSavedIn', entry.saved_in.title || t('popupUntitledLogin')))
          : onSave && el('button', { class: 'chip gen-save', type: 'button', onclick: attempt(async () => onSave(await passwordOf(entry.id), entry.site || '')) }, t('qaSaveAsLogin'))));
  }

  async function clearAll() {
    if (!(await askInstead(root, { title: t('generatedClearTitle'), text: t('generatedClearText'), no: t('commonCancel'), yes: t('generatedClear') }))) return;
    try {
      await call('popup.generated-clear');
    } catch (err) {
      failed(err);
    }
    await load();
  }

  return { el: root, load };
}
