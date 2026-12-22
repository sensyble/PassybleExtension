// The browser vault's stored file doesn't open (`broken` of vault.state and popup.state: `{ kind, at, prev_at,
// has_previous }`): the words for it, in the popup and on the setup page.
import { messageLocale, t } from './i18n.js';

/** When a copy was saved, or '' when that isn't known. */
export function savedAt(ms) {
  if (!(ms > 0)) return '';
  try { return new Intl.DateTimeFormat(messageLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(ms); } catch { return ''; }
}

export function brokenVaultText(broken) {
  return broken?.kind === 'newer' ? t('vaultNewerText') : t('vaultBrokenText', savedAt(broken?.at));
}

/** The button for the earlier copy, always with its date where one is known. */
export function usePreviousLabel(broken) {
  const date = savedAt(broken?.prev_at);
  return date ? t('vaultUsePrevious', date) : t('vaultUsePreviousUndated');
}
