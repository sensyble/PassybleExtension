// The core speaks the browser's UI language once the WebAssembly loads.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.__passFakeWasm = true;
globalThis.fetch = async () => ({});
let ui = 'de-AT';
globalThis.__passI18n = { getMessage: () => '', getUILanguage: () => ui };

const { coreLanguageFor } = await import('../src/shared/core-message.js');
const { loadWasm } = await import('../src/background/local/wasm.js');
const fake = await import('./helpers/fake-wasm.js');

test('UI languages map to the 9 core tags, English for anything else', () => {
  const cases = { en: 'en', 'en-GB': 'en', de: 'de', 'de-AT': 'de', es_419: 'es', fr: 'fr', hi: 'hi', id: 'id', in: 'id',
    ja: 'ja', ko: 'ko', zh: 'zh-CN', 'zh-CN': 'zh-CN', zh_CN: 'zh-CN', 'zh-TW': 'en', pt: 'en', '': 'en', undefined: 'en' };
  for (const [from, to] of Object.entries(cases)) assert.equal(coreLanguageFor(from === 'undefined' ? undefined : from), to, from);
});

test('loading the WebAssembly sets the core language from chrome.i18n.getUILanguage()', async () => {
  await loadWasm((p) => p);
  assert.equal(fake.fakeLanguage.tag, 'de');
});
