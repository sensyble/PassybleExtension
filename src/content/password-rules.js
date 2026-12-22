// What a new-password field says about allowed passwords (`passwordrules`, `pattern`, minlength /
// maxlength), as far as the generator cares. Only clear cases count; anything else says nothing.
import { DEFAULT_LENGTH } from '../shared/generator.js';

const OPEN_CLASSES = new Set(['special', 'ascii-printable', 'unicode']);
const CLASS = String.raw`(?:\[(?:\\[dw]|[A-Za-z0-9_-])+\]|\\[dw])`;
const QUANT = String.raw`(?:[+*?]|\{\d+(?:,\d*)?\})?`;
const LOOKAHEAD = String.raw`\(\?=\.\*${CLASS}\)`;
const ATOM_RE = new RegExp(`^(?:${LOOKAHEAD}|${CLASS}${QUANT})`);
const MAIN_RE = new RegExp(`^${CLASS}(${QUANT})$`);

function int(v) {
  const n = Number.parseInt(String(v ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** `text` cut at each `sep` outside a [custom class], which may hold any character (`[-;,]`). */
function splitOutside(text, sep) {
  const out = [''];
  let inside = false;
  for (const ch of text) {
    if (ch === '[') inside = true;
    else if (ch === ']') inside = false;
    if (ch === sep && !inside) out.push('');
    else out[out.length - 1] += ch;
  }
  return out;
}

/** The special characters of a custom class like `[-().&@]`, "" for a class of letters and digits. */
function classSymbols(token) {
  const m = /^\[(.*)\]$/s.exec(token.trim());
  return m ? [...new Set(m[1])].filter((c) => /[!-/:-@[-`{-~]/.test(c)).join('') : '';
}

/** `passwordrules`: { symbols?: false, symbolSet?, minLength?, maxLength? }; `symbolSet`: one of these is a must. */
export function parsePasswordRules(text) {
  const out = {};
  if (typeof text !== 'string' || !text.trim()) return out;
  let classes = false;
  let open = false;
  let must = '';
  for (const part of splitOutside(text, ';')) {
    const at = part.indexOf(':');
    if (at < 0) continue;
    const name = part.slice(0, at).trim().toLowerCase();
    const value = part.slice(at + 1).trim();
    if (name === 'required' || name === 'allowed') {
      classes = true;
      const tokens = splitOutside(value, ',');
      for (const token of tokens) if (OPEN_CLASSES.has(token.trim().toLowerCase())) open = true;
      // "required: lower, [-]" is met by either; only a class of its own must be there.
      if (name === 'required' && tokens.length === 1) must ||= classSymbols(tokens[0]);
    } else if (name === 'minlength') {
      out.minLength = int(value);
    } else if (name === 'maxlength') {
      out.maxLength = int(value);
    }
  }
  if (classes && !open) {
    if (must) out.symbolSet = must;
    else out.symbols = false;
  }
  return out;
}

/** `pattern`: { symbols?: false, minLength?, maxLength? } for the clear cases only. */
export function parsePattern(pattern) {
  if (typeof pattern !== 'string') return {};
  let rest = pattern.trim().replace(/^\^/, '').replace(/\$$/, '');
  if (!rest) return {};
  const main = [];
  while (rest) {
    const m = ATOM_RE.exec(rest);
    if (!m) return {};
    if (!m[0].startsWith('(?=')) main.push(m[0]);
    rest = rest.slice(m[0].length);
  }
  if (!main.length) return {};
  const out = { symbols: false };
  if (main.length === 1) {
    const q = /\{(\d+)(?:(,)(\d*))?\}$/.exec(MAIN_RE.exec(main[0])?.[1] || '');
    if (q) {
      out.minLength = int(q[1]);
      out.maxLength = q[2] ? int(q[3]) : int(q[1]);
    }
  }
  return out;
}

const PIN_NAME = /(?:^|[^a-z])pin(?:[^a-z]|$)|[a-z]Pin(?:[^a-z]|$)/;

/** { minLength?, maxLength? } (4 to 12 digits) when the field looks like a PIN field, else null: a name or id with "pin", or numeric input with a length of 4 to 12. */
export function pinFieldOf(el) {
  if (!el?.getAttribute) return null;
  const max = int(el.getAttribute('maxlength'));
  const min = int(el.getAttribute('minlength'));
  const fits = max >= 4 && max <= 12;
  const named = PIN_NAME.test(el.getAttribute('name') || '') || PIN_NAME.test(el.id || '');
  const numeric = /^(?:numeric|decimal)$/i.test(el.getAttribute('inputmode') || '');
  if (!(named && (!max || fits)) && !(numeric && fits)) return null;
  const out = {};
  if (min >= 4 && min <= 12) out.minLength = min;
  if (fits) out.maxLength = max;
  return out;
}

/** { symbols?: false, symbolSet?, minLength?, maxLength?, pin? }. maxLength only when 8 or more, minLength capped at 128 like the generator. */
export function passwordLimitsOf(el) {
  if (!el?.getAttribute) return {};
  const rules = parsePasswordRules(el.getAttribute('passwordrules'));
  const pattern = parsePattern(el.getAttribute('pattern'));
  const maxes = [rules.maxLength, pattern.maxLength, int(el.getAttribute('maxlength'))].filter((n) => n >= 8);
  const mins = [rules.minLength, pattern.minLength, int(el.getAttribute('minlength'))].filter(Boolean);
  const out = {};
  if (rules.symbolSet) out.symbolSet = rules.symbolSet;
  else if (rules.symbols === false || pattern.symbols === false) out.symbols = false;
  if (mins.length) out.minLength = Math.min(128, Math.max(...mins));
  if (maxes.length) out.maxLength = Math.min(...maxes);
  const pin = pinFieldOf(el);
  if (pin) out.pin = pin;
  return out;
}

/** `length` (the generator's) made to fit `limits` (passwordLimitsOf): never under 8. */
export function fitLength(length, limits = {}) {
  let n = length;
  if (limits.minLength) n = Math.max(n, limits.minLength);
  if (limits.maxLength) n = Math.min(n, limits.maxLength);
  return Math.max(8, n);
}

/** { symbols?: false, length? }: the generator's length fitted to the field. */
export function passwordRulesOf(el) {
  const limits = passwordLimitsOf(el);
  const length = fitLength(DEFAULT_LENGTH, limits);
  const out = {};
  if (limits.symbols === false) out.symbols = false;
  if (length !== DEFAULT_LENGTH) out.length = length;
  return out;
}
