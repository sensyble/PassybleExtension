// The vault in this browser as far as unsaved forms and generated passwords go: the real LocalBackend and kept.js on the
// WebAssembly stand-in. Demo data only.
import { LocalBackend } from '../../src/background/local/local-backend.js';
import { createKept } from '../../src/background/local/kept.js';
import { keySession } from '../../src/background/local/session.js';
import { memoryVaultStore } from '../../src/background/local/vault-store.js';
import { BrowserAgent, draftMerge } from './fake-wasm.js';
import { fail, ok } from './popup.js';
import { sessionArea } from './session-area.js';

export const MASTER = 'demo master';

/** `answer(msg)` for openPopup: kept.js's own messages, undefined for the rest. `asked`: how often the master password was. */
export async function keptVault({ area = sessionArea(), store = memoryVaultStore(), verify = false, shared = null, now = Date.now, logins = [], typed = [] } = {}) {
  const make = () => new LocalBackend({
    wasm: async () => ({ BrowserAgent }), store, session: keySession(area), config: async () => ({ device_id: 'test-device', verify_each_fill: verify }),
    setTimeout: () => null, clearTimeout: () => {}, log: { error() {}, warn() {} }, now,
  });
  const w = { local: make(), area, store, asked: 0, remake: () => { w.local = make(); w.kept = keep(); } };
  const keep = () => createKept({
    session: area, local: w.local, browserOnly: async () => {}, now,
    teams: async () => shared && ({ keptVaults: () => Object.keys(shared), keptRef: (id) => ({ vault_id: id, logins: shared[id] }) }),
    run: async (fn, msg, grants = 1) => {
      try {
        return await fn(null);
      } catch (err) {
        if (err.code !== 'verification_required') throw err;
        w.asked++;
        const got = [];
        while (got.length < grants) got.push((await w.local.verifyPassword(MASTER)).grant);
        return fn(...got);
      }
    },
    itemOf: (kind, id, grant) => (kind === 'login' ? w.local.loginItem(id, grant) : w.local.typedItem(id, grant)),
    merge: async (draft, current) => JSON.parse(draftMerge(JSON.stringify(draft), JSON.stringify(current))).result,
  });
  w.kept = keep();
  if (!(await store.load())) {
    await w.local.create(MASTER);
    await w.local.withAgent(async (agent) => { agent.vault.logins.push(...structuredClone(logins)); agent.vault.typed = structuredClone(typed); agent._write(); });
  }
  w.call = (type, payload = {}) => w.kept.pageHandlers[type]({ type, ...payload });
  w.answer = async (msg) => {
    if (!w.kept.pageHandlers[msg.type]) return undefined;
    try { return ok(await w.kept.pageHandlers[msg.type](msg)); } catch (err) { return fail(err.code || 'internal', err.message); }
  };
  w.used = (password, url) => w.local.request('generate.used', { password, ...(url ? { url } : {}) });
  return w;
}
