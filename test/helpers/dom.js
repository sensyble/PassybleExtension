import { JSDOM } from 'jsdom';

export function makeDom(html, { url = 'https://example.com/login' } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, { url, pretendToBeVisual: true });
  return { dom, window: dom.window, document: dom.window.document };
}

/**
 * Dispatches `event` with isTrusted = true, like a real user action. jsdom's dispatchEvent() always
 * makes events untrusted (as browsers do), so this goes through jsdom's internal dispatch.
 */
export async function dispatchTrusted(target, event) {
  // jsdom 31 keeps its generated IDL helpers here (before: lib/jsdom/living/generated/utils.js).
  const { default: utils } = await import('jsdom/lib/generated/idl/utils.js');
  const impl = utils.implForWrapper(event);
  impl.isTrusted = true;
  return utils.implForWrapper(target)._dispatch(impl);
}

/**
 * The text an element shows through CSS generated content: each child span's `::before { content: "..." }`
 * escapes, read from the <style> elements of its root (reveal.js, gen-options.js and the menu's preview).
 */
export function generatedText(el) {
  const root = el.getRootNode();
  const css = [...root.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  const content = new Map();
  for (const m of css.matchAll(/\.([\w-]+)::before \{ content: "((?:\\[0-9a-f]{6})*)"; \}/g)) {
    content.set(m[1], m[2].replace(/\\([0-9a-f]{6})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16))));
  }
  return [...el.querySelectorAll('span')].map((s) => [...s.classList].map((c) => content.get(c) ?? '').join('')).join('')
    .replaceAll('␣', ' ');
}
