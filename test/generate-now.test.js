import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateNow } from '../src/shared/generate-now.js';
import { cleanOptions } from '../src/shared/generate-prefs.js';

const WORDS = ['abacus', 'zebra', 'yoga', 'acorn'];
const make = (options, more = {}) => {
  const asked = [];
  return generateNow({ options: cleanOptions(options), ask: async (p) => { asked.push(p); return { password: 'Agent-Password-1!' }; }, words: async () => WORDS, ...more })
    .then((got) => ({ ...got, asked }));
};

test('the agent makes what it can, with the chosen length', async () => {
  const got = await make({ length: 33 });
  assert.deepEqual(got, { password: 'Agent-Password-1!', byAgent: true, asked: [{ length: 33 }] });
  assert.deepEqual((await make({ length: 12 }, { symbols: false })).asked, [{ length: 12, symbols: false }]);
});

test('letters only, a passphrase, no agent, or symbols where none are wanted: made here', async () => {
  const digits = await make({ lowercase: false, uppercase: false, length: 9 }, { symbols: false });
  assert.match(digits.password, /^\d{9}$/);
  assert.equal(digits.byAgent, false);
  assert.match((await make({ mode: 'passphrase', words: 5 })).password, /^(\S+-){4}\S+$/);
  const alone = await make({ length: 25 }, { ask: async () => { throw new Error('gone'); } });
  assert.equal(alone.password.length, 25);
  assert.equal(alone.byAgent, false);
  assert.match((await make({ length: 14 }, { symbols: false, ask: async () => ({ password: 'With-Symbols!' }) })).password, /^[A-Za-z0-9]{14}$/);
});

test('a refusal ends it; no wordlist: a password instead', async () => {
  assert.equal(await generateNow({ options: cleanOptions({}), ask: async () => { throw new Error('no'); }, words: async () => null, refused: () => true }), null);
  assert.equal((await make({ mode: 'passphrase', length: 22 }, { words: async () => { throw new Error('no file'); } })).password.length, 22);
});
