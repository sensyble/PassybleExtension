// `sync.now` answer: `{ synced, failed: [{ vault, reason }], no_sync }`, plus `browser: true` in browser mode and
// `files_waiting: [{ vault, files, reason }]` when attached files of a synced vault couldn't go up yet, and in browser
// mode `waiting: [{ vault, reason }]` for shared vaults whose changes wait for a manager.
// An older desktop app answers "unknown method", reported as `not_supported` / `needs_update`.
import { t, tp } from './i18n.js';
import { friendlyError, withStop } from './messages.js';

const MAX_NAME = 120;
const MAX_REASON = 300;

/** Why attached files wait (`FilesWaitReason` of the core) and what to do, in the browser's language. */
const FILES_WHY = Object.freeze({
  server_too_old: 'syncFilesWhyServerTooOld', storage_full: 'syncFilesWhyStorageFull', too_large: 'syncFilesWhyTooLarge',
  offline: 'syncFilesWhyOffline', not_on_this_device: 'syncFilesWhyNotHere',
});

function filesWaiting(list) {
  return (Array.isArray(list) ? list : [])
    .map((f) => ({ vault: oneLine(f?.vault, MAX_NAME), files: Math.floor(Number(f?.files)) || 0, reason: oneLine(f?.reason, 40) }))
    .filter((f) => f.files > 0);
}

export function syncResult(raw) {
  const n = Number(raw?.synced);
  const failed = vaultReasons(raw?.failed);
  const waiting = vaultReasons(raw?.waiting);
  const files = filesWaiting(raw?.files_waiting);
  return { synced: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0, failed, no_sync: raw?.no_sync === true, browser: raw?.browser === true,
    ...(waiting.length ? { waiting } : {}), ...(files.length ? { files_waiting: files } : {}) };
}

function vaultReasons(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && typeof f === 'object')
    .map((f) => ({ vault: oneLine(f.vault, MAX_NAME), reason: oneLine(f.reason, MAX_REASON) }));
}

function oneLine(value, max) {
  return (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function syncNeedsUpdate(err) {
  if (!err || err.code !== 'not_supported') return false;
  return err.reason === 'needs_update' || /unknown method/i.test(String(err.message || ''));
}

/** What to tell the user after a sync: `{ text, kind }` with kind done, waiting (changes or attached files), failed, none, update or error. */
export function syncOutcome({ result = null, error = null } = {}) {
  if (error) {
    if (syncNeedsUpdate(error)) return { text: t('syncNeedsUpdate'), kind: 'update' };
    return { text: friendlyError(error), kind: 'error' };
  }
  const r = syncResult(result);
  if (r.failed.length) {
    const first = r.failed[0];
    const reason = first.reason || friendlyError({ code: 'internal' });
    let text;
    if (r.failed.length > 1) text = tp('syncFailedMany', r.failed.length, first.vault || t('syncVaultUnnamed'), withStop(reason));
    else if (first.vault) text = t('syncFailed', first.vault, reason);
    else text = t('syncFailedNoName', reason);
    return { text, kind: 'failed' };
  }
  if (r.no_sync) return { text: r.browser ? t('syncNoneBrowser') : t('syncNoneApp'), kind: 'none' };
  if (r.waiting) return { text: t('syncWaiting', r.waiting[0].vault, r.waiting[0].reason), kind: 'waiting' };
  if (r.files_waiting) {
    const count = r.files_waiting.reduce((sum, f) => sum + f.files, 0);
    const why = t(FILES_WHY[r.files_waiting[0].reason] || 'syncFilesWhyLater');
    return { text: tp('syncFilesWaiting', count, why), kind: 'waiting' };
  }
  return { text: t('syncDone'), kind: 'done' };
}
