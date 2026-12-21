// coreMessageIs: the switch between the WebAssembly's catalog match and the old English match, and the real
// WebAssembly recognising a real core error. The real part is skipped when src/wasm/ isn't built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { coreMessageIs, setCoreLanguage } from '../src/shared/core-message.js';

const ENGLISH = /uses an older Passyble/i;

test('with coreMessageIs in the glue, its answer decides (a German text without the English words matches)', () => {
  const seen = [];
  const glue = { coreMessageIs: (m, k) => { seen.push([m, k]); return m === 'jemand nutzt ein altes Passyble'; } };
  assert.equal(coreMessageIs(glue, 'jemand nutzt ein altes Passyble', 'share.needs_update', ENGLISH), true);
  assert.deepEqual(seen, [['jemand nutzt ein altes Passyble', 'share.needs_update']]);
});

test('with coreMessageIs in the glue, the English fallback is not used', () => {
  const glue = { coreMessageIs: () => false };
  assert.equal(coreMessageIs(glue, 'bob uses an older Passyble', 'share.needs_update', ENGLISH), false);
});

test('a glue whose coreMessageIs throws is a no', () => {
  const glue = { coreMessageIs: () => { throw new Error('boom'); } };
  assert.equal(coreMessageIs(glue, 'bob uses an older Passyble', 'share.needs_update', ENGLISH), false);
});

test('without coreMessageIs, the old English match is used', () => {
  assert.equal(coreMessageIs({}, 'bob uses an older Passyble', 'share.needs_update', ENGLISH), true);
  assert.equal(coreMessageIs(null, 'bob uses an older Passyble', 'share.needs_update', ENGLISH), true);
  assert.equal(coreMessageIs({}, 'something else', 'share.needs_update', ENGLISH), false);
  assert.equal(coreMessageIs({}, 'bob uses an older Passyble', 'share.needs_update'), false);
});

test('setCoreLanguage passes the tag on, and says false when the glue has no setLanguage', () => {
  const tags = [];
  assert.equal(setCoreLanguage({ setLanguage: (t) => tags.push(t) }, 'de'), true);
  assert.equal(setCoreLanguage({ setLanguage: (t) => tags.push(t) }, ''), true);
  assert.deepEqual(tags, ['de', undefined]);
  assert.equal(setCoreLanguage({}, 'de'), false);
});

const dir = new URL('../src/wasm/', import.meta.url);
const built = existsSync(new URL('pass_wasm_bg.wasm', dir));

test('the real WebAssembly recognises a real core error by key, in English and German', { skip: !built && 'src/wasm/ is not built (npm run wasm)' }, async () => {
  const glue = await import(new URL('pass_wasm.js', dir));
  await glue.default({ module_or_path: readFileSync(new URL('pass_wasm_bg.wasm', dir)) });
  if (typeof glue.coreMessageIs !== 'function') throw new Error('src/wasm/ is from a core without coreMessageIs: npm run wasm');
  const realMessage = () => String(JSON.parse(glue.secretKeyText('P1-not-a-key')).error.message);
  const english = realMessage();
  assert.ok(glue.coreMessageIs(english, 'recovery.wrong_length'), `recognised: ${english}`);
  assert.equal(glue.coreMessageIs(english, 'share.needs_update'), false);
  assert.equal(glue.coreMessageIs('bob uses an older Passyble. Ask them to update Passyble, then add them again', 'share.needs_update'), true);
  glue.setLanguage('de');
  try {
    const german = realMessage();
    assert.notEqual(german, english, 'the core now speaks German');
    assert.ok(glue.coreMessageIs(german, 'recovery.wrong_length'), `recognised: ${german}`);
  } finally {
    glue.setLanguage(undefined);
  }
  assert.equal(realMessage(), english);
});
