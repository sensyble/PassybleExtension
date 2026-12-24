// Passwords Passyble generated that couldn't be saved yet: it was locked, or the app wasn't running, or that save was
// declined. In memory only, for 30 minutes, and gone with the tab unless the form was sent: then the site has the
// password and it exists nowhere else. One per tab and site, the last one generated, and beside it those already sent.
// A password the user typed is never in here.

export const HELD_TTL_MS = 30 * 60_000;
const MAX_HELD = 20;

export function createHeldPasswords({ now = () => Date.now() } = {}) {
  let list = [];
  const live = () => {
    list = list.filter((x) => now() - x.at < HELD_TTL_MS);
    return list;
  };
  const here = (tabId, origin) => live().filter((x) => x.tabId === tabId && x.origin === origin && !x.closed);
  const drop = (gone) => { list = list.filter((x) => !gone.includes(x)); };

  return {
    /** `{ tabId, frameId, origin, url, username, password, kind, vault }`; a newer one of the tab and site replaces it, unless its form was sent. */
    keep(entry) {
      drop(here(entry.tabId, entry.origin).filter((x) => !x.used || x.password === entry.password));
      const kept = { used: false, closed: false, replaced: null, at: now(), ...entry };
      list.push(kept);
      if (list.length > MAX_HELD) list = list.slice(-MAX_HELD);
      return kept;
    },
    /**
     * A form was sent. `over`: with a password typed over the generated one, which waits for what comes of that login (`cap`).
     * True when its page was asked about the vault: a sent one is saved without that.
     */
    used(tabId, origin, { password, username, over, cap }) {
      const all = here(tabId, origin);
      const same = all.find((x) => x.password === password);
      if (same) Object.assign(same, { used: true, replaced: null, ...(username ? { username, guessed: false } : {}) });
      else if (over) for (const x of all) if (!x.used) x.replaced = cap;
      if (!same?.asked || same.vault) return false;
      same.failedAt = 0;
      return true;
    },
    name(tabId, origin, username) {
      const x = here(tabId, origin).at(-1);
      if (x && (!x.username || x.guessed) && x.kind !== 'change') Object.assign(x, { username, guessed: false });
    },
    /** Takes out what `save` is the save of: the same password, or the one its password was typed over. */
    pullFor(tabId, origin, save) {
      const mine = here(tabId, origin).filter((x) => x.password === save.password || (x.replaced && x.replaced === save.cap));
      drop(mine);
      return mine;
    },
    /** What waits for this tab and site. */
    waits: (tabId, origin) => here(tabId, origin).length > 0,
    putBack(entries) { list.push(...entries); },
    /** The user doesn't want this password saved. */
    forget(tabId, origin, password) {
      drop(here(tabId, origin).filter((x) => x.password === password));
    },
    /** Takes out the last one whose form wasn't sent (`unused`), or the last one. */
    pullLast(tabId, origin, { unused = false } = {}) {
      const x = here(tabId, origin).filter((y) => !unused || !y.used).at(-1) || null;
      if (x) drop([x]);
      return x;
    },
    /** The user wants another try. `intoAsked`: the open vault it was asked about is the right one. */
    tryAgain(tabId, origin, { intoAsked = false } = {}) {
      for (const x of here(tabId, origin)) {
        x.failedAt = 0;
        if (intoAsked && !x.vault && x.asked) x.vault = x.asked;
      }
    },
    remove(x) { drop([x]); },
    has: (x) => live().includes(x),
    tabClosed(tabId) {
      list = live().filter((x) => x.tabId !== tabId || x.used);
      for (const x of list) if (x.tabId === tabId) x.closed = true;
    },
    /** A newer one of the same tab and site waits too. */
    newerThan: (x) => live().slice(live().indexOf(x) + 1).some((y) => y.tabId === x.tabId && y.origin === x.origin),
    all: () => [...live()],
    /** `known`: those made for a vault that is known stay, and wait for it. A sent one of an unknown vault stays too. */
    clear({ known = false } = {}) { list = known ? list.filter((x) => x.vault || x.used) : []; },
    get size() { return live().length; },
  };
}
