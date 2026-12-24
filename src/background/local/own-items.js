// The vault in this browser is kept whole here, without the app: any of its logins is edited and deleted from the
// popup's search (`popup.login-*`), of whatever site or none, and the trash is in Settings (`popup.trash*`). For the
// extension's own pages only (background.js pageHandlers): a page's script changes a login only through the
// protocol's methods, which check its site.
import { ErrorCode, PassError } from '../../shared/errors.js';

const badItem = () => new PassError(ErrorCode.INVALID_PARAMS, 'Bad item id');

/**
 * `local`: LocalBackend. `teams()`: the shared vaults open in this browser, or null. `run(fn, msg)`: unlocks when needed
 * and asks for the master password when each use is confirmed: `fn(grant)`. `changed()`: tells the other pages.
 */
export function createOwnItems({ local, teams, browserOnly, run, itemId, editFields, totpParam, changed }) {
  /** A login's request: a shared vault's own answer, else the home vault's. */
  async function onLogin(method, params, home, grant) {
    const shared = await teams();
    return shared ? shared.handle(method, params, home, { grant }) : home();
  }

  const login = (id, grant) => onLogin('logins.get_for_edit', { id }, () => local.loginItem(id, grant), grant);

  async function trash() {
    const own = await local.trash();
    const shared = await teams();
    const items = [...(own.items || []), ...(shared ? await shared.trash() : [])].sort((a, b) => b.trashed_at - a.trashed_at);
    return { items, retention_ms: Number(own.retention_ms) || 0 };
  }

  /** `call(vault, grant, ...)` on the vault whose trash holds the item: a shared one takes its id first. */
  async function onTrashed(msg, call) {
    await browserOnly();
    const id = itemId(msg.id);
    if (msg.vault !== undefined && (typeof msg.vault !== 'string' || msg.vault.length > 128)) throw badItem();
    const res = await run(async (grant) => {
      const shared = msg.vault ? await teams() : null;
      return shared && shared.has(msg.vault) ? call(shared, grant, msg.vault, id) : call(local, grant, id);
    }, msg);
    changed();
    return res;
  }

  const pageHandlers = {
    /** A login whole for the editor (secrets included). */
    async 'popup.login-get'(msg) {
      await browserOnly();
      const id = itemId(msg.id);
      return run((grant) => login(id, grant), msg);
    },

    /** Its current 2FA code, for the open editor. */
    async 'popup.login-code'(msg) {
      await browserOnly();
      const id = itemId(msg.id);
      return run(async (grant) => {
        const shared = await teams();
        return (shared && await shared.code(id, { grant })) || local.loginCode(id, grant);
      }, msg);
    },

    async 'popup.login-save'(msg) {
      await browserOnly();
      const id = itemId(msg.id);
      const fields = editFields(msg.fields);
      const res = await run((grant) => onLogin('logins.update', { id, fields }, () => local.loginSave(id, fields, grant), grant), msg);
      changed();
      return res;
    },

    /** To the trash. */
    async 'popup.login-delete'(msg) {
      await browserOnly();
      const id = itemId(msg.id);
      const res = await run((grant) => onLogin('logins.delete', { id }, () => local.loginDelete(id, grant), grant), msg);
      changed();
      return res;
    },

    /** A 2FA secret typed in a login's editor, read without a website; saves nothing. */
    async 'popup.login-totp-check'(msg) {
      await browserOnly();
      const totp = totpParam(msg.totp, false);
      return run(() => local.totpPreview(totp), msg);
    },

    /** Deleted items of every vault here the user may change: titles and dates, never a secret. */
    async 'popup.trash'(msg) {
      await browserOnly();
      return run(trash, msg);
    },

    'popup.trash-restore': (msg) => onTrashed(msg, (vault, _grant, ...of) => vault.trashRestore(...of)),
    'popup.trash-delete': (msg) => onTrashed(msg, (vault, grant, ...of) => vault.trashPurge(...of, grant)),
  };
  return { pageHandlers, login };
}
