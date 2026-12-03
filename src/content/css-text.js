// A secret shown as CSS generated content instead of text: Chromium's window.find() searches closed shadow
// roots, so a page could guess a text node character by character, but find() skips generated content.
// Used by reveal.js, gen-options.js and the inline menu's generated-password preview.

/** A CSS string with every character escaped, e.g. `"\00006a\000068"`. */
export function cssEscapedString(text) {
  let out = '"';
  for (const ch of text) out += '\\' + ch.codePointAt(0).toString(16).padStart(6, '0');
  return out + '"';
}

/** Runs of 'l' letters, 'd' digits, 'y' symbols or 's' spaces (shown as ␣). */
export function charRuns(text) {
  const runs = [];
  for (const ch of text) {
    const kind = /\p{Nd}/u.test(ch) ? 'd' : /\p{L}|\p{M}/u.test(ch) ? 'l' : /\s/u.test(ch) ? 's' : 'y';
    const shown = kind === 's' ? '␣' : ch;
    const last = runs[runs.length - 1];
    if (last?.kind === kind) last.text += shown;
    else runs.push({ kind, text: shown });
  }
  return runs;
}
