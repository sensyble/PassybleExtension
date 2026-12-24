// One look and one vocabulary: only the named tokens (src/ui/tokens.css, mirrored for the in-page UI in
// src/content/ui-common.js) and the shared words. A value here that is off the scale is a new inconsistency:
// use a token, or add it to the short list of exceptions with its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function walk(dir, ext, out = []) {
  for (const name of readdirSync(path.join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(root, rel)).isDirectory()) { if (name !== 'wasm') walk(rel, ext, out); } else if (rel.endsWith(ext)) out.push(rel);
  }
  return out;
}

const noComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const TOKENS = noComments(read('src/ui/tokens.css'));
const BASE = noComments(/const BASE_CSS = `([\s\S]*?)\n`;/.exec(read('src/content/ui-common.js'))[1]);

/** Style sheets, and the CSS in the template strings of the in-page UI. */
const SHEETS = [
  ...walk('src', '.css').map((file) => [file, noComments(read(file))]),
  ...walk('src/content', '.js').flatMap((file) => [...read(file).matchAll(/`([^`]*\{[^`]*:[^`]*\}[^`]*)`/g)]
    .filter((m) => /[\w)\]*]\s*\{\s*[a-z-]+:/.test(m[1])).map((m) => [file, noComments(m[1])])),
];

/** Every `property: value` that is not a custom property. */
function declarations() {
  const out = [];
  for (const [file, css] of SHEETS) {
    for (const m of css.replace(/@font-face\s*\{[^}]*\}/g, '').matchAll(/([{;]\s*)(-?[a-z][a-z-]*)\s*:\s*([^;{}]+)/g)) out.push({ file, prop: m[2], value: m[3].trim() });
  }
  return out;
}

const DECLARATIONS = declarations();
const show = ({ file, prop, value }) => `${file}: ${prop}: ${value}`;

test('text sizes come from the scale', () => {
  assert.ok(DECLARATIONS.length > 500, 'the style sheets were read');
  const bad = DECLARATIONS.filter(({ prop, value }) => (prop === 'font-size' || prop === 'font') && /\d(?:px|rem|em|pt)\b/.test(value));
  assert.deepEqual(bad.map(show), []);
  const sizes = [...TOKENS.matchAll(/--fs-([a-z]+):\s*([\d.]+px)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(sizes, ['xs 11px', 'sm 12px', 'body 13px', 'md 14px', 'lg 16px', 'title 20px', 'code 16px']);
});

test('weights are 400, 500, 600 or 700', () => {
  const bad = DECLARATIONS.filter(({ prop, value }) => {
    const weight = prop === 'font-weight' ? value : prop === 'font' ? /^(\d{3})\b/.exec(value)?.[1] : null;
    return weight && /^\d+$/.test(weight) && !['400', '500', '600', '700'].includes(weight);
  });
  assert.deepEqual(bad.map(show), []);
});

test('corners are tokens', () => {
  const ok = /^(?:(?:var\(--r(?:-[a-z]+)?\)|50%|0|inherit)(?:\s+|$))+(?:!important)?$/;
  assert.deepEqual(DECLARATIONS.filter(({ prop, value }) => /^border(?:-[a-z]+)*-radius$/.test(prop) && !ok.test(value)).map(show), []);
});

test('colours are tokens', () => {
  const EXCEPTIONS = [
    ['src/account/account.css', 'background: #ffffff'], // a QR code is scanned in black on white
    ['src/account/account.css', 'fill: #000000'],
    ['src/popup/popup.css', 'background: #ffffff'], // sites draw their icons for white
  ];
  const bad = DECLARATIONS.filter(({ file, prop, value }) => {
    if (!/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(value)) return false;
    if (/shadow$/.test(prop) && /rgba\(0, 0, 0,/.test(value)) return false; // shadows are black in both themes
    return !EXCEPTIONS.some(([f, d]) => f === file && d === `${prop}: ${value}`);
  });
  assert.deepEqual(bad.map(show), []);
});

test('no amber and no blue anywhere in the UI code', () => {
  const found = [];
  for (const file of [...walk('src', '.css'), ...walk('src', '.js'), ...walk('src', '.html')]) {
    if (file === 'src/shared/brands.js') continue; // other companies' marks
    for (const m of read(file).matchAll(/#([0-9a-f]{6})\b/gi)) {
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
      const amber = r > 150 && g > 50 && g < r * 0.85 && b < 60;
      const blue = b > 120 && b - Math.max(r, g) > 40;
      if (amber || blue) found.push(`${file}: ${m[0]}`);
    }
  }
  assert.deepEqual(found, []);
});

/** Custom properties of the light and the dark theme: the first block, and the one in the dark media query. */
function themes(css, selector) {
  const props = (block) => Object.fromEntries([...(block || '').matchAll(/(--[a-z][a-z0-9-]*):\s*([^;]+);/g)].map((m) => [m[1], m[2].replace(/\s+/g, ' ').trim()]));
  const at = css.search(/@media \(prefers-color-scheme: dark\)/);
  const block = (text) => new RegExp(`${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(text)?.[1];
  return { light: props(block(css.slice(0, at))), dark: props(block(css.slice(at))) };
}

test('the in-page UI has the tokens of the pages', () => {
  const page = themes(TOKENS, ':root');
  const inPage = themes(BASE, '.pass-ui');
  assert.ok(Object.keys(inPage.light).length > 30 && Object.keys(inPage.dark).length > 15);
  // The page behind a card can be black: in dark mode its shadow keeps a line around it.
  const OWN = new Set(['--font', '--mono', 'dark --shadow']);
  for (const theme of ['light', 'dark']) {
    for (const [name, value] of Object.entries(inPage[theme])) {
      if (OWN.has(name) || OWN.has(`${theme} ${name}`)) continue;
      assert.equal(value, page[theme][name], `${theme} ${name}`);
    }
  }
});

test('the English words: one spelling and one name for each thing', () => {
  const en = JSON.parse(read('_locales/en/messages.json'));
  const RULES = [
    [/\be-mail/i, 'email'],
    [/\bretry\b/i, 'Try again'],
    [/\((?:no username|untitled|not named)\)/i, 'No username, Untitled (no brackets)'],
    [/\b(?:please|sorry|oops)\b|!(?!@)/i, 'plain words'],
    [/\b(?:log in|log out|sign off)\b/i, 'Sign in, Sign out'],
    [/\b(?:can ?not|could not|is not running)\b/i, "can't, couldn't, isn't"],
    [/recognise|organisation|favourite|licence|colour/i, 'American spelling'],
    [/\.\.\./, '… (one character)'],
    [/"/, 'curly quotes around names'],
    [/[\u2010-\u2015]/, 'a plain hyphen'],
    [/\u2019/, "a straight apostrophe"],
  ];
  const bad = [];
  for (const [key, { message }] of Object.entries(en)) {
    for (const [re, use] of RULES) if (re.test(message)) bad.push(`${key}: "${message}" (use ${use})`);
  }
  assert.deepEqual(bad, []);
});

test('full stops: none after a single sentence in a title, a button, a notice or a field error', () => {
  // Texts under a title or a setting are prose and end with one.
  const PROSE = /(?:Details?|Lead|Text|Hint|Body|Warn|Warning|Note)$|^extDescription$|^welcome(?:Pin|StartNoVault)|^syncFilesWhy|^httpAuth(?:Insecure|Locked)$/;
  const ONE_OFF = new Set(['serverCheckWindow', 'optionsShortcutHelpFirefox', 'accountOtherInBrowser', 'driveNeedsAppMove', 'driveTurnOnInApp',
    'accountKeysAppOnly', 'qaReplacesTotp', 'optionsAutoLockMinutes', 'vaultAppInstalledHere', 'typedEditInApp',
    'typedHonorificPlaceholder' /* ends with an abbreviation */]);
  const more = /(?:[.!?…।]\s|[。！？]\s?)\S/;
  const bad = [];
  for (const locale of readdirSync(path.join(root, '_locales'))) {
    const catalog = JSON.parse(read(`_locales/${locale}/messages.json`));
    bad.push(...Object.entries(catalog).filter(([key, { message }]) => !PROSE.test(key.replace(/_[a-z]+$/, '')) && !ONE_OFF.has(key)
      && /[.。।]$/.test(message) && !more.test(message)).map(([key, { message }]) => `${locale} ${key}: ${message}`));
    // The line under a setting always has one.
    bad.push(...Object.entries(catalog).filter(([key, { message }]) => /^(?:setting|options)\w+Details$/.test(key) && !/[.。।]$/.test(message))
      .map(([key, { message }]) => `${locale} ${key}: ${message}`));
  }
  assert.deepEqual(bad, []);
});
