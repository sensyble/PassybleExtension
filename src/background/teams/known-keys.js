// The quantum-resistant sharing keys this browser has seen for other people (as the desktop app's known_keys.rs).
// The account service hands out everyone's keys, so it could leave that part out of an answer, as if the person still
// used an older Passyble, and what is shared with them would start without it. `strongest` puts it back: a person's
// X-Wing key is signed with the signing key that their fingerprint covers, so the copy kept here is as good as the
// service's.
//
// Public keys only, kept over a sign-out: the service can end a session, and must not make this browser forget.
import { idbStore, memoryStore } from './teams-store.js';

/**
 * `check(keys)` is the core's answer about public keys (`publicKeysCheck`): `{ valid, kem, fingerprint }`. `store` keeps
 * `{ id, keys }`, one per account and fingerprint: new keys of a person never inherit anything from the old ones.
 */
export function createKnownKeys({ store, check, log = console }) {
  let loading = null;

  // A read that fails is an error, never "nothing seen": without it a missing part couldn't be told.
  function seen() {
    loading ??= store.all().then((recs) => new Map(recs.map((r) => [r.id, r.keys])));
    loading.catch(() => { loading = null; });
    return loading;
  }

  const idOf = (account, fingerprint) => `${account} ${fingerprint}`;

  /** The keys with an X-Wing key seen for this account and fingerprint, or null. */
  async function seenFor(account, fingerprint) {
    const keys = fingerprint ? (await seen()).get(idOf(account, fingerprint)) : null;
    if (!keys || keys.account !== account) return null;
    const is = await check(keys);
    return is?.valid && is.kem && is.fingerprint === fingerprint ? keys : null;
  }

  return {
    seenFor,
    /** `keys` as the service gave them, or the same person's same keys with the quantum-resistant part seen before. */
    async strongest(keys) {
      const is = keys && typeof keys === 'object' ? await check(keys) : null;
      if (!is?.valid) return keys;
      if (!is.kem) return (await seenFor(keys.account, is.fingerprint)) || keys;
      const id = idOf(keys.account, is.fingerprint);
      const map = await seen().catch(() => null);
      if (map?.get(id)?.kem_pub === keys.kem_pub) return keys;
      map?.set(id, keys);
      await store.put({ id, keys }).catch((err) => log.debug?.('[Passyble] sharing keys not kept', err?.name || err));
      return keys;
    },
  };
}

// A database of its own: a new version of `passyble-teams` could not be opened by an earlier extension.
export function defaultKnownKeysStore() {
  return globalThis.indexedDB ? idbStore('passyble-known-keys', 'keys', 'id') : memoryStore('id');
}
