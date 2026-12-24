// What the vault in this browser keeps in its sealed drafts file beside the vault file (pass-core `drafts.rs`): the popup's
// unsaved forms (`popup.draft-*`, 10 of them for 7 days) and the passwords generated lately (`popup.generated-*`, 20 for 30
// days). For the extension's own pages only. A form of an item in a shared vault is reached through that open vault.
// (Backticks around the names of WebAssembly calls: they aren't message names, see test/i18n.test.js.)
import { ErrorCode, PassError } from '../../shared/errors.js';

/** storage.session: the new item's form a tab had open last (`{ [tabId]: { id, at, origin } }`), no more than its draft's id. */
export const TAB_FORMS_KEY = 'keptForms';
/** For this long a new item's form opens again by itself in its tab. */
export const REOPEN_MS = 10 * 60_000;
const MAX_FORMS = 50;
const MAX_TEXT = 1024 * 1024;

const bad = (what) => new PassError(ErrorCode.INVALID_PARAMS, what);
const text = (value, max = 256) => (typeof value === 'string' ? value.slice(0, max) : '');
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function idOf(value) {
  if (typeof value !== 'string' || !value || value.length > 128) throw bad('Bad id');
  return value;
}

/**
 * `local`: LocalBackend. `teams()`: the shared vaults open in this browser, or null. `run(fn, msg, grants)`: unlocks when
 * needed and, when each use is confirmed, asks once for the master password: `fn(...grants)`. `itemOf(kind, id, grant)`: an
 * item whole for its editor. `merge(draft, current)`: pass-core's `draftMerge`.
 */
export function createKept({ session = null, local, teams, browserOnly, run, itemOf, merge, now = Date.now }) {
  const ids = new Map(); // form -> its draft's id
  const ended = new Set(); // forms saved or discarded: a late put brings nothing back
  let turn = Promise.resolve(); // one change after the other, so that a form gets one draft
  const inTurn = (fn) => {
    const mine = turn.then(fn);
    turn = mine.catch(() => {});
    return mine;
  };
  /** Asked again right before: a vault held for its move into the app (held-move.js) is neither read nor written here. */
  const keptCall = async (name, args) => { await browserOnly(); return local.keptCall(name, args); };
  const limit = (known) => { for (const key of known.keys()) if (known.size > MAX_FORMS) known.delete(key); };
  const formOf = (value) => (typeof value === 'string' && value.length <= 64 ? value : '');

  /** The vault an item is in: `shared(meta)` gives the shared one to a call, `id` is '' for the vault of this browser. */
  async function place(vault) {
    const open = vault ? await teams() : null;
    return open?.keptVaults().includes(vault) ? { id: vault, shared: (meta) => open.keptRef(vault, meta) } : { id: '', shared: () => undefined };
  }

  async function places() {
    const open = await teams();
    return [await place(''), ...(open ? open.keptVaults() : []).map((id) => ({ id, shared: (meta) => open.keptRef(id, meta) }))];
  }

  // ---- The tabs' forms --------------------------------------------------------------------------

  const tabForms = async () => (await session?.get(TAB_FORMS_KEY).catch(() => null))?.[TAB_FORMS_KEY] || {};

  async function noteTab(tabId, entry) {
    if (!session || !Number.isInteger(tabId)) return;
    const all = Object.fromEntries(Object.entries(await tabForms()).filter(([, f]) => now() - f.at < REOPEN_MS));
    if (entry) all[tabId] = entry; else delete all[tabId];
    await session.set({ [TAB_FORMS_KEY]: all }).catch(() => {});
  }

  /** The draft to open by itself in tab `tabId` at `origin`, or ''. */
  async function hereFor(tabId, origin) {
    const form = (await tabForms())[tabId];
    const age = form ? now() - form.at : -1;
    return age >= 0 && age < REOPEN_MS && form.origin === origin ? form.id : '';
  }

  // ---- Unsaved forms ----------------------------------------------------------------------------

  async function list() {
    const out = [];
    for (const at of await places()) {
      const res = await keptCall(`drafts`, (meta) => [at.shared(meta)]);
      for (const d of res.drafts || []) out.push({ id: d.id, vault: at.id, item_id: d.item_id, kind: d.kind, title: d.item_title || d.title, changed_at: d.changed_at });
    }
    return out.sort((a, b) => b.changed_at - a.changed_at);
  }

  const pageHandlers = {
    /**
     * Keeps a form's changes: `{ id }`, null when nothing differs. `form`: a name of the popup's own for the open form.
     * `base`: the form as it was loaded, `{}` for a new item, so that its preset values are in the draft.
     */
    async 'popup.draft-put'(msg) {
      await browserOnly();
      const d = msg.draft;
      if (!isObject(d) || !isObject(d.base) || !isObject(d.mine)) throw bad('Bad draft');
      const form = formOf(msg.form);
      const itemId = d.item_id ? idOf(d.item_id) : '';
      const input = { item_id: itemId, kind: text(d.kind, 32), title: text(d.title), base_updated_at: 0, base: d.base, mine: d.mine };
      if (JSON.stringify(input).length > MAX_TEXT) throw bad('Too large');
      return inTurn(async () => {
        if (ended.has(form)) return { id: null };
        const at = await place(text(d.vault, 128));
        const id = ids.get(form) || (d.id ? idOf(d.id) : '');
        const res = await keptCall(`draftPut`, (meta) => [JSON.stringify({ ...input, id, vault_id: at.id }), at.shared(meta)]);
        if (form && res.id) { ids.set(form, res.id); limit(ids); }
        if (!itemId) await noteTab(msg.tabId, res.id ? { id: res.id, at: now(), origin: text(msg.origin) } : null);
        return { id: res.id ?? null };
      });
    },

    /**
     * The unsaved forms, newest first, without their values. `here`: the one to open by itself in this tab. A locked vault
     * tells only that this tab has one.
     */
    async 'popup.draft-list'(msg) {
      await browserOnly();
      return inTurn(async () => {
        const here = await hereFor(msg.tabId, text(msg.origin));
        if ((await local.info()).locked) return { locked: true, drafts: [], here };
        const drafts = await list();
        return { locked: false, drafts, here: drafts.some((d) => d.id === here) ? here : '' };
      });
    },

    /** `{ draft, item }`: a draft with its values and its item as it is today (null for a new one), after one question. */
    async 'popup.draft-open'(msg) {
      await browserOnly();
      const id = idOf(msg.id);
      return run(async (first, second) => {
        const found = (await list()).find((d) => d.id === id);
        if (!found) throw new PassError(ErrorCode.NOT_FOUND, 'no such draft');
        const item = found.item_id ? await itemOf(found.kind, found.item_id, first ?? null) : null;
        const at = await place(found.vault);
        const draft = await keptCall(`draftOpen`, (meta) => [id, at.shared(meta), (item ? second : first) ?? undefined]);
        return { draft: { ...found, base: draft.base, mine: draft.mine }, item };
      }, msg, 2);
    },

    /** `{ item, conflicts }`: a draft put on the form as it is today (`current`); what both changed keeps today's value. */
    async 'popup.draft-merge'(msg) {
      await browserOnly();
      if (!isObject(msg.draft) || !isObject(msg.current)) throw bad('Bad draft');
      const { id, vault, item_id, kind, title, changed_at, base, mine } = msg.draft;
      return merge({ summary: { id, vault_id: vault, item_id, kind, title, item_title: '', changed_at, base_changed: true }, base_updated_at: 0, base, mine }, msg.current);
    },

    /** Saved or discarded. */
    async 'popup.draft-discard'(msg) {
      await browserOnly();
      const form = formOf(msg.form);
      return inTurn(async () => {
        const id = ids.get(form) || (msg.id ? idOf(msg.id) : '');
        if (form) { ended.add(form); limit(ended); ids.delete(form); }
        const tab = Object.entries(await tabForms()).find(([, f]) => f.id === id);
        if (tab) await noteTab(Number(tab[0]), null);
        if (id) await keptCall(`draftDiscard`, [id]);
        return {};
      });
    },

    // ---- Recently generated -------------------------------------------------------------------------

    /** Newest first, never the passwords. `saved_in`: the login that has it today, in any vault open here. */
    async 'popup.generated-list'() {
      await browserOnly();
      if ((await local.info()).locked) return { generated: [] };
      const { generated = [] } = await keptCall(`generatedList`);
      const missing = generated.filter((g) => !g.saved_in);
      if (missing.length) {
        for (const at of (await places()).slice(1)) {
          const { saved = [] } = await keptCall(`generatedSaved`, (meta) => [at.shared(meta)]);
          for (const { id, ...where } of saved) for (const g of missing) if (g.id === id) g.saved_in ??= where;
        }
      }
      return { generated };
    },

    /** One of them, to show, to copy or for a new login. */
    async 'popup.generated-password'(msg) {
      await browserOnly();
      const id = idOf(msg.id);
      return run((grant) => keptCall(`generatedPassword`, [id, grant ?? undefined]), msg);
    },

    async 'popup.generated-delete'(msg) {
      await browserOnly();
      const id = idOf(msg.id);
      return run(() => keptCall(`generatedDelete`, [id]), msg);
    },

    async 'popup.generated-clear'(msg) {
      await browserOnly();
      return run(() => keptCall(`generatedClear`), msg);
    },
  };

  return {
    pageHandlers,
    tabClosed: (tabId) => inTurn(async () => { if (tabId in await tabForms()) await noteTab(tabId, null); }),
    /** Another account, vault or mode: no form opens by itself any more. The drafts stay sealed with their vault. */
    forgetTabs: () => inTurn(() => session?.remove(TAB_FORMS_KEY).catch(() => {})),
  };
}
