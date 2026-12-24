// Watches the popup's open form: knows whether something was changed, asks before throwing it away, and keeps it
// for this tab (shared/drafts.js) while it is unsaved, because a click beside the popup closes it.
import { t } from '../shared/i18n.js';

const SAVE_AFTER_MS = 150;
const LOOK_EVERY_MS = 1000;

/**
 * `drafts`: createDrafts(). `tabId()`: the tab the popup stands for. `vault()`: resolves to a name for the vault that
 * is open. `origin()`: the site of the tab, for a form that belongs to it.
 */
export function mountFormKeeper({ drafts, tabId, vault, origin }) {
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
    if (!form) return;
    const f = form;
    const values = changes(f);
    const text = JSON.stringify(values);
    if (text === f.last) return;
    f.last = text;
    if (!values) {
      if (f.owns) { f.owns = false; drop(f.tabId); }
      return;
    }
    f.owns = true;
    writing = f.vault.then((name) => drafts.save(f.tabId, { kind: f.kind, fresh: f.id === null, vault: name, origin: f.origin,
      data: { id: f.id, ...f.about, values } })).catch(() => {});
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
     * `id` (null: a new item) and `about` (what else opening it again needs).
     */
    start({ kind, id = null, about = {}, siteBound = false, root, read }) {
      stop();
      const pristine = Object.fromEntries(Object.entries(read()).map(([k, v]) => [k, JSON.stringify(v)]));
      form = { kind, id, about, read, pristine, last: 'null', owns: false, tabId: tabId(), origin: siteBound ? origin() : '' };
      if (!drafts.usable) return;
      form.vault = Promise.resolve().then(vault);
      for (const type of ['input', 'change', 'click']) root.addEventListener(type, touched);
      // Generators and pickers fill fields without an event.
      lookTimer = setInterval(look, LOOK_EVERY_MS);
    },
    /** The values just put back are the kept ones: they are this form's from now on. */
    restored() { if (form) form.owns = true; },
    get dirty() { return !!form && !!changes(); },
    /** The form goes away without an answer (the popup closes, the vault locks): what was typed stays kept. */
    pause() { if (drafts.usable) look(); stop(); },
    /** Saved or discarded. */
    finish() {
      if (form?.owns) drop(form.tabId);
      stop();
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

let asking = null; // the question on screen: `asking(false)` keeps editing

function button(cls, id, label, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.id = id;
  b.textContent = label;
  b.addEventListener('click', onclick);
  return b;
}

/**
 * "Discard your changes?" in place of the form's `footer`. Resolves true for Discard. Asked again while it is up
 * (Esc, Back) it means: keep editing.
 */
export function askDiscard(footer) {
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
    title.textContent = t('discardTitle');
    const text = document.createElement('p');
    text.id = 'discard-text';
    text.textContent = t('discardText');
    const actions = document.createElement('div');
    actions.className = 'ed-actions';
    asking = (yes) => {
      asking = null;
      box.remove();
      footer.hidden = false;
      if (!yes) before?.focus?.();
      resolve(yes);
    };
    const keep = button('btn', 'discard-keep', t('discardKeep'), () => asking?.(false));
    actions.append(keep, button('btn primary danger-fill', 'discard-ok', t('discardOk'), () => asking?.(true)));
    box.append(title, text, actions);
    footer.hidden = true;
    footer.after(box);
    keep.focus();
  });
}
