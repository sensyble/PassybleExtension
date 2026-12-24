// Private windows (Incognito, InPrivate): browsers keep an extension off there until the user allows it on the
// extension's own page. Settings and the setup guide say so and open that page.
import { ext, isGecko } from './api.js';
import { chromiumPlatform, Platform } from './app-versions.js';

/** The browser's page of this extension, or null where no extension may open it (Firefox). */
export function extensionPageUrl({ gecko = isGecko, nav = globalThis.navigator, id = ext.runtime?.id } = {}) {
  if (gecko || !id) return null;
  return `${chromiumPlatform(nav) === Platform.EDGE ? 'edge' : 'chrome'}://extensions/?id=${id}`;
}

/** Whether the user allowed Passyble in private windows; null: the browser doesn't say. */
export async function privateWindowsAllowed() {
  try {
    const allowed = await ext.extension.isAllowedIncognitoAccess();
    return typeof allowed === 'boolean' ? allowed : null;
  } catch {
    return null;
  }
}

export function openExtensionPage() {
  Promise.resolve(ext.tabs.create({ url: extensionPageUrl() })).catch(() => {});
}
