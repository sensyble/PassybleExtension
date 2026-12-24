// The password generator's options in the popup: the editor's (behind its chevron) and the Generate view's.
import { icon } from '../shared/svg-icon.js';
import { t } from '../shared/i18n.js';
import { MIN_LENGTH, PASSPHRASE_MIN_WORDS, wordsOf } from '../shared/generator.js';
import { cleanOptions, generatorOptions, prefersNoSymbols, rememberOptions, rememberSymbols } from '../shared/generate-prefs.js';
import { generateNow } from '../shared/generate-now.js';
import { LENGTH_MAX, WORDS_MAX } from '../content/gen-options.js';

const CHAR_TYPES = [['uppercase', 'A-Z', 'genUppercase'], ['lowercase', 'a-z', 'genLowercase'], ['digits', '0-9', 'genDigits'],
  ['symbols', '!@#', 'genSymbols']];

let wordList = null;
/** The passphrase wordlist (62 KB), loaded the first time a passphrase is made here; null if it can't be. */
function passphraseWords() {
  wordList ??= import('../shared/passphrase-words.js').then((m) => wordsOf(m.PASSPHRASE_WORDS), () => { wordList = null; return null; });
  return wordList;
}

/**
 * `panel`: the options (ids `<prefix>-...`); every change makes a new password and is remembered, as in the in-page
 * generator. `regenerate`: with a button of its own for another one. `onPassword({ password, byAgent })` gets each one while `alive()`. `ask(params)` and `refused(err)`: see generateNow.
 */
export function mountPasswordOptions({ el, prefix, site, ask, alive, onPassword, refused, regenerate = true }) {
  let prefs = null; // { options, symbols }, read before the first password here
  let seq = 0;
  const id = (name) => `${prefix}-${name}`;
  const panel = el('div', { class: 'ed-gen', id: id('panel'), role: 'group', 'aria-label': t('genOptionsButton') });

  async function ready() {
    if (prefs) return;
    const read = { options: await generatorOptions(), symbols: !(await prefersNoSymbols(site).catch(() => false)) };
    prefs ??= read;
    sync();
  }

  async function make() {
    const mine = ++seq;
    await ready();
    const got = await generateNow({ ...prefs, ask, words: passphraseWords, refused });
    if (got && mine === seq && alive()) onPassword(got);
  }

  const mode = (value, label) => el('label', {}, el('input', { type: 'radio', name: id('mode'), value, id: id(value) }), el('span', {}, label));
  const modes = el('div', { class: 'ed-gen-modes', role: 'radiogroup', 'aria-label': t('genModeLabel') },
    mode('password', t('genModePassword')), mode('passphrase', t('genModePassphrase')));
  const slider = (name, label, min, max) => {
    const input = el('input', { type: 'range', id: id(name), min, max, step: 1 });
    const out = el('output', { for: id(name) });
    return { input, out, nodes: [el('div', { class: 'ed-gen-row' }, el('label', { for: id(name) }, label), out), input] };
  };
  const length = slider('length', t('genLength'), MIN_LENGTH, LENGTH_MAX);
  const words = slider('words', t('genWords'), PASSPHRASE_MIN_WORDS, WORDS_MAX);
  const chip = (name, text, label) => el('label', { class: 'ed-gen-chip', title: label },
    el('input', { type: 'checkbox', id: id(name), 'aria-label': label }), el('span', { 'aria-hidden': 'true' }, text));
  const passwordPart = el('div', { class: 'ed-gen-part' }, ...length.nodes,
    el('div', { class: 'ed-gen-types', role: 'group', 'aria-label': t('genTypes') }, CHAR_TYPES.map(([name, text, label]) => chip(name, text, t(label)))));
  const passphrasePart = el('div', { class: 'ed-gen-part' }, ...words.nodes,
    el('div', { class: 'ed-gen-types' }, chip('hyphens', t('genHyphensChip'), t('genHyphens'))));
  panel.append(modes, passwordPart, passphrasePart);
  if (regenerate) panel.append(el('div', { class: 'ed-gen-actions' }, el('button', { class: 'btn ghost', type: 'button', id: id('regenerate'), onclick: () => make() }, icon('retry'), el('span', {}, t('genRegenerate')))));
  const box = (name) => panel.querySelector(`#${id(name)}`);

  function sync() {
    const { options, symbols } = prefs;
    for (const radio of modes.querySelectorAll('input')) radio.checked = radio.value === options.mode;
    passwordPart.hidden = options.mode === 'passphrase';
    passphrasePart.hidden = !passwordPart.hidden;
    length.input.value = String(Math.min(LENGTH_MAX, options.length));
    length.out.textContent = length.input.value;
    words.input.value = String(Math.min(WORDS_MAX, options.words));
    words.out.textContent = words.input.value;
    const on = { ...options, symbols };
    const count = CHAR_TYPES.filter(([name]) => on[name]).length;
    for (const [name] of CHAR_TYPES) {
      box(name).checked = !!on[name];
      box(name).disabled = on[name] && count === 1;
    }
    box('hyphens').checked = symbols;
  }

  function change(next, symbols = prefs.symbols) {
    if (symbols !== prefs.symbols) rememberSymbols(site, symbols).catch(() => {});
    prefs = { options: cleanOptions({ ...prefs.options, ...next }), symbols };
    sync();
    rememberOptions(prefs.options).catch(() => {});
    make();
  }

  for (const radio of modes.querySelectorAll('input')) radio.addEventListener('change', () => change({ mode: radio.value }));
  length.input.addEventListener('input', () => change({ length: Number(length.input.value) }));
  words.input.addEventListener('input', () => change({ words: Number(words.input.value) }));
  for (const [name] of CHAR_TYPES) {
    box(name).addEventListener('change', () => (name === 'symbols' ? change({}, box(name).checked) : change({ [name]: box(name).checked })));
  }
  box('hyphens').addEventListener('change', () => change({}, box('hyphens').checked));

  return { panel, ready, make };
}
