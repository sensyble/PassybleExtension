// The note text lives in this view's DOM only and is dropped when the view closes. Copy goes through the agent
// (kept out of clipboard history, cleared after 45 s); only an app that can't copy leaves it to the browser's clipboard.
import { t } from '../shared/i18n.js';
import { icon } from '../shared/svg-icon.js';
import { friendlyError } from '../shared/messages.js';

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

/** `editNote(note)`: opens its editor, or null where notes aren't edited here (the Passyble app does that). */
export function mountNoteViewer({ body, setHeading, call, showView, onClose, snack, copy, editNote = () => null }) {
  let current = null; // { id, text } of the note on screen
  let seq = 0;        // the latest open wins; Close calls off one still on its way

  const report = (err) => { if (err?.code !== 'cancelled') snack(friendlyError(err)); };

  function clear() {
    current = null;
    body.replaceChildren();
  }

  function close() {
    seq++;
    clear();
    onClose();
  }

  async function open(note) {
    const mine = ++seq;
    let res;
    try {
      res = await call('popup.note-get', { id: note.id });
    } catch (err) {
      if (mine === seq) report(err);
      return;
    }
    if (mine !== seq) return;
    const text = typeof res?.notes === 'string' ? res.notes : '';
    current = { id: note.id, text, note };
    setHeading(res?.title || note.title || t('popupUntitled'));
    const content = text
      ? el('pre', { class: 'note-text', id: 'note-text', tabindex: 0, 'aria-label': t('popupNoteText') }, text)
      : el('div', { class: 'empty note-empty', id: 'note-text' }, el('div', { class: 'state-icon', 'aria-hidden': 'true' }, icon('note', { size: 22 })),
        el('p', { class: 'empty-title' }, t('popupNoteEmpty')));
    const copyBtn = el('button', { class: 'btn primary', type: 'button', id: 'note-copy', disabled: !text,
      onclick: () => copyNote(note) }, icon('copy'), t('popupCopyNote'));
    const edit = editNote(note);
    // Two buttons fit in every language: Edit takes the place of Close, which the header's Back does too.
    const first = edit ? el('button', { class: 'btn', type: 'button', id: 'note-edit', onclick: () => edit() }, icon('edit'), t('popupEdit'))
      : el('button', { class: 'btn', type: 'button', id: 'note-close', onclick: () => close() }, t('commonClose'));
    body.replaceChildren(content, el('div', { class: 'ed-actions note-actions' }, first, copyBtn));
    showView();
    content.focus?.();
  }

  async function copyNote(note) {
    try {
      const res = await call('popup.note-get', { id: note.id, copy: true });
      snack(res?.copied === true ? t('popupCopiedNoteClears') : t('popupNoteEmpty'));
    } catch (err) {
      // An app that can't copy: the text on screen goes through the browser's clipboard instead.
      if (err?.code === 'not_supported' && current?.id === note.id && current.text) {
        await copy(current.text, 'note');
        return;
      }
      report(err);
    }
  }

  return {
    open,
    reload: () => open(current.note),
    copy: copyNote,
    close,
    clear,
    get isOpen() { return current !== null; },
  };
}
