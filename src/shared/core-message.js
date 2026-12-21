// Tells the core's error messages apart by catalog key (share.needs_update, account_key.approver_outdated), in
// whatever language the core speaks, with the WebAssembly's `coreMessageIs`. A build without it falls back to
// the English wording of the message.

/** Whether `message` is the core's text `key`. `fallback` (a RegExp) is used only when `glue` has no coreMessageIs. */
export function coreMessageIs(glue, message, key, fallback) {
  const text = String(message ?? '');
  if (typeof glue?.coreMessageIs === 'function') {
    try { return !!glue.coreMessageIs(text, key); } catch { return false; }
  }
  return fallback instanceof RegExp ? fallback.test(text) : false;
}

/** Sets the language of the core's messages (a BCP 47 tag) when the WebAssembly can; false when it can't. */
export function setCoreLanguage(glue, tag) {
  if (typeof glue?.setLanguage !== 'function') return false;
  try { glue.setLanguage(tag || undefined); return true; } catch { return false; }
}

const CORE_TAGS = ['en', 'de', 'es', 'fr', 'hi', 'id', 'ja', 'ko', 'zh-CN'];

/** The core's language for a browser UI language (`de-AT`, `zh_CN`, `in`): one of the 9 supported tags, else `en`. */
export function coreLanguageFor(uiLanguage) {
  const tag = String(uiLanguage || '').trim().replace(/_/g, '-');
  if (!tag) return 'en';
  const lower = tag.toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-')) {
    return /^zh-(tw|hk|mo|hant)/.test(lower) ? 'en' : 'zh-CN';
  }
  const base = lower.split('-')[0] === 'in' ? 'id' : lower.split('-')[0];
  return CORE_TAGS.find((c) => c.toLowerCase() === base) || 'en';
}
