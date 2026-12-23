// Generated passwords that couldn't be saved yet: Passyble was locked, or the app wasn't running. In memory only, one
// per tab and site, for 30 minutes, and gone with the tab unless the form was sent: then the site has the password and
// it exists nowhere else.

export const HELD_TTL_MS = 30 * 60_000;
const MAX_HELD = 20;

export function createHeldPasswords({ now = () => Date.now() } = {}) {
  let list = [];
  const live = () => {
    list = list.filter((x) => now() - x.at < HELD_TTL_MS);
    return list;
  };
  const find = (tabId, origin) => live().find((x) => x.tabId === tabId && x.origin === origin && !x.closed);

  return {
    /** `{ tabId, frameId, origin, url, username, password, kind }`; a newer one of the tab and site replaces it. */
    keep(entry) {
      list = live().filter((x) => x.closed || x.tabId !== entry.tabId || x.origin !== entry.origin);
      list.push({ used: false, closed: false, at: now(), ...entry });
      if (list.length > MAX_HELD) list = list.slice(-MAX_HELD);
    },
    /** The form was sent: its values count, also when the user typed another password into a sign-up. */
    used(tabId, origin, { password, username, generated, kind }) {
      const x = find(tabId, origin);
      if (!x || (!generated && kind !== 'signup')) return;
      Object.assign(x, { used: true, password, username: username || x.username });
    },
    name(tabId, origin, username) {
      const x = find(tabId, origin);
      if (x && (!x.username || x.guessed) && x.kind !== 'change') Object.assign(x, { username, guessed: false });
    },
    /** Takes one out: it is saved, or not wanted. */
    pull(tabId, origin) {
      const x = find(tabId, origin) || null;
      if (x) list = list.filter((y) => y !== x);
      return x;
    },
    tabClosed(tabId) {
      list = live().filter((x) => x.tabId !== tabId || x.used);
      for (const x of list) if (x.tabId === tabId) x.closed = true;
    },
    /** All of them, to be saved now. */
    take() {
      const all = live();
      list = [];
      return all;
    },
    get size() { return live().length; },
  };
}
