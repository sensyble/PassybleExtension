// The trash of the vault in this browser (Settings > Vault): what was deleted here or on another device in the last
// 30 days, put back or deleted for good. Titles, kinds and dates only: no secret comes to this page.
import { t, tp } from '../shared/i18n.js';
import { icon } from '../shared/svg-icon.js';
import { friendlyError } from '../shared/messages.js';
import { kindIcon, kindLabel } from '../shared/item-types.js';

const DAY_MS = 86_400_000;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, String(v));
  }
  node.append(...children.flat().filter(Boolean));
  return node;
}

/** "Removed for good in 12 days" for an item that goes at `at`. */
export function purgeText(at, now = Date.now()) {
  const days = Math.floor((at - now) / DAY_MS);
  if (days <= 0) return t('trashToday');
  return days === 1 ? t('trashTomorrow') : tp('trashInDays', days);
}

/** `send(type, payload)`: a background request. `flash(text)`: the page's notice. Returns `render(locked)`. */
export function mountTrash({ list, send, flash }) {
  let seq = 0;
  let asking = null; // the item "Delete for good?" is up for: the list isn't redrawn under it

  const button = (label, cls, onclick, extra = {}) => el('button', { class: `btn${cls}`, type: 'button', onclick, ...extra }, label);
  const message = (text, ...after) => el('div', { class: 'row' }, el('span', { class: 'row-icon' }, icon('trash', { size: 20 })),
    el('span', { class: 'row-text' }, el('span', { class: 'name' }, text)), ...after);

  /** `prompt`: the user asked for it, so a locked vault asks for the master password. */
  async function load(prompt = false) {
    const mine = ++seq;
    asking = null;
    let res;
    try {
      res = await send('popup.trash', prompt ? {} : { inline: true });
    } catch (err) {
      if (mine !== seq) return;
      if (err?.code === 'locked' || err?.code === 'cancelled') showLocked();
      else list.replaceChildren(message(friendlyError(err), button(t('popupRetry'), '', () => load(true))));
      return;
    }
    if (mine !== seq) return;
    const items = Array.isArray(res?.items) ? res.items : [];
    list.replaceChildren(...(items.length ? items.map(row) : [message(t('trashEmpty'))]));
  }

  function showLocked() {
    seq++;
    asking = null;
    list.replaceChildren(message(t('trashLocked'), button(t('popupUnlock'), '', () => load(true), { id: 'trash-unlock' })));
  }

  const payload = (item) => ({ id: item.id, ...(item.vault?.id ? { vault: item.vault.id } : {}) });
  const nameOf = (item) => item.title || t('popupUntitled');

  function row(item) {
    const kind = item.kind === 'login' ? '' : kindLabel(item.kind);
    const sub = [item.detail || kind, item.vault?.name].filter(Boolean).join(' · ');
    const node = el('div', { class: 'row trash-row', role: 'listitem', 'data-id': item.id },
      el('span', { class: 'row-icon' }, icon(item.kind === 'login' ? 'key' : kindIcon(item.kind), { size: 20 })),
      el('span', { class: 'row-text' }, el('span', { class: 'name' }, nameOf(item)), sub ? el('span', { class: 'caption' }, sub) : null,
        el('span', { class: 'caption' }, purgeText(Number(item.purge_at) || 0))),
      el('span', { class: 'status-actions' },
        button(t('trashRestore'), '', (e) => act(e.currentTarget, 'popup.trash-restore', item, 'trashRestored'), { 'data-act': 'restore' }),
        button(t('optionsDeleteForGood'), ' ghost danger', () => ask(item, node), { 'data-act': 'delete' })));
    return node;
  }

  function ask(item, node) {
    asking = item.id;
    const back = () => { asking = null; const again = row(item); box.replaceWith(again); again.querySelector('[data-act="delete"]').focus(); };
    const cancel = button(t('commonCancel'), '', back, { 'data-act': 'cancel' });
    const box = el('div', { class: 'row trash-ask', role: 'alertdialog', 'aria-labelledby': 'trash-ask-title', 'aria-describedby': 'trash-ask-text', 'data-id': item.id },
      el('span', { class: 'row-text' }, el('span', { class: 'name', id: 'trash-ask-title' }, t('trashConfirmTitle')),
        el('span', { class: 'caption', id: 'trash-ask-text' }, t(item.vault ? 'trashConfirmText' : 'trashConfirmLocalText', nameOf(item)))),
      el('span', { class: 'status-actions' }, cancel,
        button(t('optionsDeleteForGood'), ' primary danger-fill', (e) => act(e.currentTarget, 'popup.trash-delete', item, 'trashGone'), { 'data-act': 'confirm' })));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); back(); } });
    node.replaceWith(box);
    cancel.focus();
  }

  async function act(btn, type, item, done) {
    btn.disabled = true;
    try {
      await send(type, payload(item));
      flash(t(done, nameOf(item)));
    } catch (err) {
      btn.disabled = false;
      if (err?.code === 'cancelled') return;
      flash(friendlyError(err));
      // Restored or gone meanwhile, on another device or page.
      if (err?.code !== 'not_found') return;
    }
    await load();
  }

  return (locked) => {
    if (locked) showLocked();
    else if (!asking) load();
  };
}
