// Watches the popup's open form: knows whether something was changed, asks before throwing it away, and keeps it while it
// is unsaved, because a click beside the popup closes it. One place keeps it, never both: with the vault in this browser that
// vault's own sealed drafts (background/local/kept.js, 7 days); with the Passyble app, and in a private window, the
// tab's sealed form (shared/drafts.js, 10 minutes, nothing on disk but a key).
import { t } from '../shared/i18n.js';

const SAVE_AFTER_MS = 150;
const LOOK_EVERY_MS = 1000;

/**
 * `drafts`: createDrafts(). `tabId()`: the tab the popup stands for. `vault()`: resolves to a name for the vault that
 * is open. `origin()`: the site of the tab, for a form that belongs to it. `kept()`: the vault in this browser keeps the
 * forms, through `send(type, payload)`.
 */
export function mountFormKeeper({ drafts, tabId, vault, origin, kept = () => false, send = null }) {
  let form = null; // { kind, id, read, siteBound, pristine, last, owns } while a form is open
  let saveTimer = 0;
  let lookTimer = 0;
  let writing = Promise.resolve(); // the last save on its way

  function changes(f = form) {
    const now = f.read();
    const out = {};
    for (const [key, value] of Object.entries(now)) if (JSON.stringify(value) !== f.pristine[key]) out[key] = value;
    return Object.keys(out).length ? out : null;
  }

  function look() {
    // While the person chooses between two values the form has only one of them: what is kept stays as it was.
    if (!form || asking?.choice) return;
    const f = form;
    const values = changes(f);
    const text = JSON.stringify(values);
    if (text === f.last) return;
    f.last = text;
    if (f.kept) { put(f, !!values); return; }
    if (!values) {
      if (f.owns) { f.owns = false; drop(f.tabId); }
      return;
    }
    f.owns = true;
    writing = f.vault.then((name) => drafts.save(f.tabId, { kind: f.kind, fresh: f.id === null, vault: name, origin: f.origin,
      data: { id: f.id, ...f.about, values } })).catch(() => {});
  }

  /** Every answer is left alone: after a lock the one before this is still kept. */
  function put(f, changed) {
    f.owns = changed;
    const mine = f.read();
    // A new item's preset values (the tab's website) belong to its draft: it may be continued on another site.
    const base = !changed ? mine : f.id === null ? {} : Object.fromEntries(Object.entries(f.pristine).map(([k, v]) => [k, JSON.parse(v)]));
    writing = send('popup.draft-put', { form: f.name, tabId: f.tabId, origin: origin(), draft: { id: f.draftId, vault: f.id === null ? mine.vault || '' : f.vault,
      item_id: f.id ?? '', kind: f.about.itemKind || f.kind, title: String(mine.title ?? ''), base, mine } }).catch(() => {});
  }

  const drop = (id) => { writing = writing.then(() => drafts.drop(id)).catch(() => {}); };

  const touched = () => { clearTimeout(saveTimer); saveTimer = setTimeout(look, SAVE_AFTER_MS); };

  function stop() {
    asking?.(false);
    clearTimeout(saveTimer);
    clearInterval(lookTimer);
    form = null;
  }

  return {
    /**
     * A form is open as it was loaded. `read()` gives its values by name; only the changed ones are kept, with
     * `id` (null: a new item) and `about` (what else opening it again needs). `inVault`: the shared vault `id` is in.
     */
    start({ kind, id = null, about = {}, siteBound = false, root, read, inVault = '' }) {
      stop();
      const pristine = Object.fromEntries(Object.entries(read()).map(([k, v]) => [k, JSON.stringify(v)]));
      form = { kind, id, about, read, pristine, last: 'null', owns: false, tabId: tabId(), origin: siteBound ? origin() : '',
        kept: !!kept(), name: '', draftId: '', vault: '' };
      if (form.kept) Object.assign(form, { name: globalThis.crypto.randomUUID(), vault: inVault || '' });
      else if (!drafts.usable) return;
      else form.vault = Promise.resolve().then(vault);
      for (const type of ['input', 'change', 'click']) root.addEventListener(type, touched);
      // Generators and pickers fill fields without an event.
      lookTimer = setInterval(look, LOOK_EVERY_MS);
    },
    /** The values just put back are the kept ones: they are this form's from now on. */
    restored(draftId = '') { if (form) Object.assign(form, { owns: true, draftId, last: JSON.stringify(changes()) }); },
    get dirty() { return !!form && !!changes(); },
    /** The form goes away without an answer (the popup closes, the vault locks): what was typed stays kept. */
    pause() { if (form?.kept || drafts.usable) look(); stop(); },
    /** Saved or discarded. */
    finish() {
      if (form?.kept) {
        if (form.owns) writing = send('popup.draft-discard', { form: form.name, id: form.draftId }).catch(() => {});
      } else if (form?.owns) drop(form.tabId);
      stop();
    },
    /** Whether the vault in this browser keeps the forms: `list` then, else `peek` and `take`. */
    get inVault() { return !!kept(); },
    /** `{ locked, drafts, here }` (kept.js), or null. */
    async list() {
      await writing;
      return send('popup.draft-list', { tabId: tabId(), origin: origin() }).catch(() => null);
    },
    /**
     * A draft (`popup.draft-open`) put on the open form: `{ values, conflicts }`, every value of the form with the draft's
     * changes, and the names of those the saved item changed too, which still have its value.
     */
    async merge(draft) {
      const current = form.read();
      if (!draft.item_id) return { values: { ...blank(current), ...draft.mine }, conflicts: [] };
      const { item, conflicts } = await send('popup.draft-merge', { draft, current });
      return { values: { ...blank(current), ...item }, conflicts: [...new Set(conflicts.map((c) => (c in current ? c : c.replace(/\.[^.]*$/, ''))))] };
    },
    /** Whether something is kept for this tab and site (`{ kind, fresh }`), without opening it. */
    async peek() {
      await writing;
      const found = await drafts.peek(tabId()).catch(() => null);
      return found && (!found.origin || found.origin === origin()) ? found : null;
    },
    /** The kept form of this tab, site and vault, or null. Only for an unlocked vault. */
    async take() {
      if (!(await this.peek())) return null;
      const name = await vault();
      const found = await drafts.open(tabId()).catch(() => null);
      return found && found.vault === name && (!found.origin || found.origin === origin()) ? { kind: found.kind, ...found.data } : null;
    },
  };
}

/** The form's values with nothing in them: the core leaves empty ones out. */
function blank(values) {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Array.isArray(v) ? [] : typeof v === 'string' ? '' : typeof v === 'boolean' ? false
    : k === 'totp' ? { kind: 'none' } : v]));
}

let asking = null; // the question on screen: `asking(false)` keeps editing; `.choice`: "Keep saved" or "Use mine"

/** True, with the focus on it, while a question stands in place of the form's buttons: nothing is saved then. `choice`: only the one between two values. */
export function answerFirst({ choice = false } = {}) {
  if (!asking || (choice && !asking.choice)) return false;
  document.getElementById('discard-keep')?.focus();
  return true;
}

function button(cls, id, label, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.id = id;
  b.textContent = label;
  b.addEventListener('click', onclick);
  return b;
}

/** "Discard your changes?" in place of the form's `footer`. Resolves true for Discard. */
export const askDiscard = (footer, { no = t('discardKeep') } = {}) => askInstead(footer, { title: t('discardTitle'), text: t('discardText'), no, yes: t('discardOk') });

/** Which values stay where the saved item and the draft changed the same `fields` (their labels). True: the user's own. */
export const askConflict = (footer, fields) => askInstead(footer, { title: t('draftConflictTitle'), text: t('draftConflictText', fields.join(', ')),
  no: t('draftKeepSaved'), yes: t('draftUseMine'), danger: false, choice: true });

/** A question in place of `footer`. Resolves true for `yes`. Asked again while it is up (Esc, Back) it means no. `danger`: `yes` deletes something. */
export function askInstead(footer, { title: heading, text: body, no, yes, danger = true, choice = false }) {
  if (asking) { asking(false); return Promise.resolve(false); }
  return new Promise((resolve) => {
    const before = document.activeElement;
    const box = document.createElement('div');
    box.className = 'ed-confirm';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-labelledby', 'discard-title');
    box.setAttribute('aria-describedby', 'discard-text');
    const title = document.createElement('p');
    title.id = 'discard-title';
    title.className = 'ed-confirm-title';
    title.textContent = heading;
    const text = document.createElement('p');
    text.id = 'discard-text';
    text.textContent = body;
    const actions = document.createElement('div');
    actions.className = 'ed-actions';
    asking = (answer) => {
      asking = null;
      box.remove();
      footer.hidden = false;
      if (!answer) before?.focus?.();
      resolve(answer);
    };
    asking.choice = choice;
    const keep = button('btn', 'discard-keep', no, () => asking?.(false));
    actions.append(keep, button(danger ? 'btn primary danger-fill' : 'btn primary', 'discard-ok', yes, () => asking?.(true)));
    box.append(title, text, actions);
    footer.hidden = true;
    footer.after(box);
    keep.focus();
  });
}
