// content/capture.js: what a press on a button means for a typed password, and what the page does with its field
// afterwards: used, refused or given up.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeDom } from './helpers/dom.js';
import { createCapture, fieldKey, pressable, pressMeans } from '../src/content/capture.js';

const PW = '<input type="password" name="pw">';
const means = (html, sel = '#go', field = '[name=pw]') => {
  const { document } = makeDom(html);
  return pressMeans(document.querySelector(sel), document.querySelector(field));
};

test('a press: the form\'s own button sends, words or not', () => {
  assert.equal(means(`<form>${PW}<button id="go"><svg></svg></button></form>`), 'strong');
  assert.equal(means(`<form id="f">${PW}</form><button id="go" form="f">Los geht's</button>`), 'strong');
  assert.equal(means(`<div>${PW}<button id="go">Log in</button></div>`), 'strong');
});

test('a press: a button without words of its own after the field may have sent it; one before it hardly', () => {
  for (const words of ['Get started', 'Join', 'Fertig', '完了', '<svg></svg>']) {
    assert.equal(means(`<div>${PW}<button id="go">${words}</button></div>`), 'likely', words);
  }
  assert.equal(means(`<div>${PW}<div id="go" role="button">OK</div></div>`), 'likely');
  assert.equal(means(`<div><button id="go">Sign up</button>${PW}<button>Sign in</button></div>`), 'weak');
  assert.equal(means(`<div>${PW}<button>Sign in</button><button id="go">Create an account</button></div>`), 'weak');
  assert.equal(means(`<form>${PW}<button>Sign in</button><button type="button" id="go">Next</button></form>`), 'weak');
});

test('a press: closing, resetting, another tab, another way in and links beside the form give it up', () => {
  for (const button of ['<button id="go">Cancel</button>', '<button id="go" aria-label="Close"><svg></svg></button>', '<button id="go">Abbrechen</button>',
    '<button id="go" type="reset">New</button>', '<button id="go" role="tab">Sign up</button>', '<button id="go">Continue with Google</button>',
    '<a id="go" href="/forgot">Forgot your password?</a>', '<a id="go" href="/signup">Sign up</a>', '<a id="go" href="https://other.test/">Home</a>']) {
    assert.equal(means(`<form>${PW}<button>Sign in</button>${button}</form>`), 'leave', button);
  }
  assert.equal(means(`<form>${PW}<a id="go" href="#">Sign in</a></form>`), 'strong', 'a link that is a button');
  assert.equal(means(`<nav><ul><li><a id="go" href="/inbox">Inbox</a></li></ul></nav><main>${'<div>'.repeat(8)}<form>${PW}</form>${'</div>'.repeat(8)}</main>`), null, 'the site\'s own menu');
});

test('a press: another form\'s own button says nothing about this field', () => {
  assert.equal(means(`<form>${PW}</form><form><input name="q"><button id="go">Search</button></form>`), null);
});

test('pressable: buttons, links, clickable things; not text, labels or fields', () => {
  const { document } = makeDom(`<button><b id="a">x</b></button><div id="b" style="cursor:pointer">x</div><p id="c">x</p><label id="d" style="cursor:pointer">x</label>
    <input id="e" style="cursor:pointer"><input id="f" type="submit">`);
  const is = (id) => !!pressable(document.getElementById(id));
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(is), [true, true, false, false, false, true]);
});

test('fieldKey: the same for a field made anew', () => {
  const { document } = makeDom('<input id=":r1:"><input id=":r7:"><input name="pw" id="x1"><input name="pw" id="x2"><input id="field-12"><input id="field-34">');
  const [a, b, c, d, e, f] = [...document.querySelectorAll('input')].map(fieldKey);
  assert.deepEqual([a === b, c === d, e === f], [true, true, true]);
});

// ---- outcome ----

let s;
function setup(html, { kind = 'login' } = {}) {
  const { document, window } = makeDom(html);
  s = { document, window, log: [], sent: 0, action: 0, rescans: 0 };
  s.observers = [];
  window.PerformanceObserver = class { constructor(cb) { this.cb = cb; } observe() { s.observers.push(this); } disconnect() { this.off = true; } };
  const visible = (el) => el.isConnected && !el.closest('[hidden]');
  const groups = () => {
    const pw = [...document.querySelectorAll('[data-pw]')].find(visible);
    const user = document.querySelector('[name=user]');
    if (!pw && !user) return [];
    return [{ passwords: pw ? [{ el: pw }] : [], newPasswords: pw && kind !== 'login' ? [pw] : [], username: user }];
  };
  s.capture = createCapture({
    doc: document, isVisible: visible, groups, groupOf: (el) => groups().find((g) => g.username === el || g.passwords.some((x) => x.el === el)) || null,
    rescan: () => { s.rescans++; }, isOwn: () => false, enabled: () => true, lastAction: () => s.action, isPassword: (el) => el.hasAttribute?.('data-pw'),
    read: (g) => (g.passwords[0].el.value ? { field: g.passwords[0].el, username: g.username?.value || '', password: g.passwords[0].el.value, kind } : null),
    send: async (login) => { s.log.push(`send ${login.username}:${login.password}`); return `id${++s.sent}`; },
    drop: (id) => s.log.push(`drop ${id}`),
    identify: (g) => s.log.push(`name ${g.username.value}`),
    used: (id) => s.log.push(`used ${id}`),
  });
}
const $ = (sel) => s.document.querySelector(sel);
const type = (sel, value) => { $(sel).value = value; s.capture.input($(sel)); };
const press = (sel) => { s.capture.press($(sel), { early: true }); s.capture.press($(sel)); };
const pass = async (ms) => { for (let left = ms; left > 0; left -= 100) { mock.timers.tick(100); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); } };
const answer = (path = '/api/login') => s.observers.filter((o) => !o.off).forEach((o) => o.cb({ getEntries: () => [
  { name: `https://example.com${path}`, startTime: s.window.performance.now(), initiatorType: 'fetch' }] }));
const FORM = (button = '<button id="go">OK</button>') => `<main><input name="user"><input data-pw type="password" name="pw">${button}</main>`;

beforeEach(() => { mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }); });
afterEach(() => { s?.capture.stop(); mock.timers.reset(); });

test('used: the field is gone after the press; the background hears of it then, once', async () => {
  setup(FORM());
  type('[name=user]', 'ann');
  type('[data-pw]', 'secret');
  press('#go');
  await pass(2000);
  assert.deepEqual(s.log, [], 'not before');
  $('main').remove();
  await pass(5000);
  assert.deepEqual(s.log, ['send ann:secret', 'used id1']);
});

test('a clear submit is sent at once (the page may be left), and used when the field is gone, also after a minute and more', async () => {
  setup(`<form>${FORM()}</form>`);
  type('[data-pw]', 'secret');
  press('#go');
  await pass(100);
  assert.deepEqual(s.log, ['send :secret']);
  await pass(120_000);
  $('main').remove();
  s.capture.check();
  await pass(1000);
  assert.deepEqual(s.log, ['send :secret'], 'the form may come back');
  await pass(1000);
  assert.deepEqual(s.log, ['send :secret', 'used id1']);
});

test('nobody pressed anything, or a minute ago: a field that goes away says nothing', async () => {
  setup(FORM());
  type('[data-pw]', 'secret');
  $('main').remove();
  s.capture.check();
  await pass(5000);
  setup(FORM());
  type('[data-pw]', 'secret');
  press('#go');
  await pass(61_000);
  $('main').remove();
  s.capture.check();
  await pass(5000);
  assert.deepEqual(s.log, []);
});

test('a second button counts only with an answered request', async () => {
  const html = `<main><button id="go">Weiter</button><input data-pw type="password" name="pw"><button>Sign in</button></main>`;
  setup(html);
  type('[data-pw]', 'secret');
  press('#go');
  $('main').remove();
  await pass(3000);
  assert.deepEqual(s.log, []);
  setup(html);
  type('[data-pw]', 'secret');
  press('#go');
  answer();
  $('main').remove();
  await pass(3000);
  assert.deepEqual(s.log, ['send :secret', 'used id1']);
});

test('the field made anew with the same name is still there; a hidden one is gone', async () => {
  setup(FORM());
  type('[data-pw]', 'secret');
  press('#go');
  $('main').innerHTML = '<input data-pw type="password" name="pw" value="secret">';
  await pass(5000);
  assert.deepEqual(s.log, []);
  $('main').hidden = true;
  await pass(5000);
  assert.deepEqual(s.log, ['send :secret', 'used id1']);
});

test('refused: an error appears, or the field comes back empty after the answer; taken back', async () => {
  for (const refuse of [() => { $('main').insertAdjacentHTML('beforeend', '<p class="form-error">Wrong</p>'); },
    () => { $('[data-pw]').value = ''; answer(); }, () => { $('[data-pw]').setAttribute('aria-invalid', 'true'); }]) {
    setup(`<form>${FORM()}</form>`);
    type('[data-pw]', 'secret');
    press('#go');
    await pass(100);
    refuse();
    await pass(6000);
    assert.deepEqual(s.log, ['send :secret', 'drop id1'], String(refuse));
  }
});

test('after a refusal: a page that goes on by itself is believed, one the user leaves is not', async () => {
  const refused = async () => {
    setup(`<form>${FORM()}</form>`);
    type('[data-pw]', 'secret');
    press('#go');
    $('main').insertAdjacentHTML('beforeend', '<p role="alert">Welcome</p>');
    await pass(4000);
  };
  await refused();
  $('main').remove();
  await pass(6000);
  assert.deepEqual(s.log, ['send :secret', 'drop id1', 'send :secret', 'used id2']);
  await refused();
  s.action = Date.now();
  $('main').remove();
  await pass(6000);
  assert.deepEqual(s.log, ['send :secret', 'drop id1']);
  assert.equal(s.capture.waiting, false);
});

test('an error that was there before the press says nothing', async () => {
  setup(`<form>${FORM()}<p class="error">Wrong</p></form>`);
  type('[data-pw]', 'secret');
  press('#go');
  await pass(6000);
  assert.deepEqual(s.log, ['send :secret']);
});

test('a sign-up whose form stays: used once it is empty and the request was answered', async () => {
  setup(FORM(), { kind: 'signup' });
  type('[data-pw]', 'secret');
  press('#go');
  $('[data-pw]').value = '';
  await pass(5000);
  assert.deepEqual(s.log, [], 'no request: a form that was cleared');
  answer();
  await pass(2500);
  assert.deepEqual(s.log, ['send :secret', 'used id1']);
});

test('a sign-up that is emptied with an error was refused', async () => {
  setup(`<form>${FORM()}</form>`, { kind: 'signup' });
  type('[data-pw]', 'secret');
  press('#go');
  $('[data-pw]').value = '';
  $('main').insertAdjacentHTML('beforeend', '<p class="error">Taken</p>');
  answer();
  await pass(5000);
  assert.deepEqual(s.log, ['send :secret', 'drop id1']);
});

test('typing the password again replaces the last try', async () => {
  setup(`<form>${FORM()}</form>`);
  type('[data-pw]', 'wrong');
  press('#go');
  await pass(500);
  type('[data-pw]', 'right');
  await pass(100);
  press('#go');
  await pass(500);
  $('main').remove();
  await pass(3000);
  assert.deepEqual(s.log, ['send :wrong', 'drop id1', 'send :right', 'used id2']);
});

test('given up: a cancel takes a submit back; closing after typing sends nothing', async () => {
  setup(`<form>${FORM()}<button type="button" id="x">Cancel</button></form>`);
  type('[data-pw]', 'secret');
  press('#go');
  await pass(500);
  press('#x');
  $('form').remove();
  await pass(3000);
  assert.deepEqual(s.log, ['send :secret', 'drop id1']);
});

test('the page is left: right after the press it was used by that, later not; a refused one never', async () => {
  setup(FORM());
  type('[data-pw]', 'secret');
  assert.equal(s.capture.leaving(), false, 'nothing pressed');
  press('#go');
  await pass(2000);
  assert.equal(s.capture.leaving(), true);
  assert.deepEqual(s.log, ['send :secret']);
  setup(FORM());
  type('[data-pw]', 'secret');
  press('#go');
  await pass(11_000);
  assert.equal(s.capture.leaving(), false);
  assert.deepEqual(s.log, []);
});

test('the pointer going down is no submit yet: moved away from the button, nothing is sent', async () => {
  setup(`<form>${FORM()}</form>`);
  type('[data-pw]', 'secret');
  s.capture.press($('#go'), { early: true });
  await pass(3000);
  assert.deepEqual(s.log, []);
});

test('a step with a username only names it, by any button after it', async () => {
  setup('<main><input name="user"><button id="go"><svg></svg></button><a id="help" href="/help">Help</a></main>');
  type('[name=user]', 'ann@x.test');
  press('#help');
  assert.deepEqual(s.log, []);
  press('#go');
  assert.deepEqual(s.log, ['name ann@x.test']);
});

test('the next step filled in at once: the password was used, and the step\'s username is told after it', async () => {
  setup(FORM(), { kind: 'signup' });
  type('[data-pw]', 'secret');
  press('#go');
  $('main').innerHTML = '<input name="user"><button id="go">Done</button>';
  type('[name=user]', 'ann@x.test');
  press('#go');
  await pass(2000);
  assert.deepEqual(s.log, ['send :secret', 'name ann@x.test', 'used id1']);
});

test('nothing runs while no login waits', async () => {
  setup(FORM());
  type('[data-pw]', 'secret');
  assert.equal(s.observers.length, 0);
  press('#go');
  assert.equal(s.observers.length, 1);
  $('main').remove();
  await pass(2000);
  assert.ok(s.observers[0].off, 'requests are no longer watched');
  assert.equal(s.capture.waiting, false);
});

// ---- given up, refused, or gone on with ----

test('buttons that give up a change, in the languages of the app, and the eye of a password field', () => {
  for (const word of ['Discard', 'Discard changes', 'Never mind', 'Maybe later', 'No thanks', 'No, thanks', 'Later', 'Don\'t save', 'Don’t save', '✕ Close',
    'Verwerfen', 'Änderungen verwerfen', 'Nicht speichern', 'Später', 'Nein, danke', 'Descartar', 'Más tarde', 'No, gracias', 'Abandonner', 'Non merci', 'Plus tard',
    '破棄', '後で', '放弃更改', '稍后', '不，谢谢', '나중에', '변경사항 취소', 'Nanti saja', 'Buang perubahan', 'बाद में', 'नहीं, धन्यवाद']) {
    assert.equal(means(`<div>${PW}<button id="go">${word}</button><button>Save</button></div>`), 'leave', word);
    assert.equal(means(`<form>${PW}<button>Save</button><button type="button" id="go">${word}</button></form>`), 'leave', word);
  }
  for (const label of ['Show password', 'Hide password', 'Toggle password visibility', 'Passwort anzeigen', 'Afficher le mot de passe', 'Mostrar contraseña', 'パスワードを表示', '显示密码', '비밀번호 표시', 'Tampilkan sandi', 'पासवर्ड दिखाएं']) {
    assert.equal(means(`<div>${PW}<button id="go" type="button" aria-label="${label}"><svg></svg></button><button>Save</button></div>`), null, label);
  }
  assert.equal(means(`<form>${PW}<button id="go">Save new password</button></form>`), 'strong');
  assert.equal(means(`<div>${PW}<button id="go">Next</button></div>`), 'strong');
});

test('discarded, or the eye and then Esc: nothing is offered', async () => {
  setup(FORM('<button id="go">Discard</button><button id="ok">Save</button>'), { kind: 'change' });
  type('[data-pw]', 'Generated-1');
  press('#go');
  $('main').remove();
  await pass(5000);
  assert.deepEqual(s.log, []);
  // An eye without a name is known by what it does.
  for (const label of [' aria-label="Show password"', '']) {
    setup(FORM(`<button id="go" type="button"${label}><svg></svg></button><button id="ok">Save</button>`), { kind: 'change' });
    type('[data-pw]', 'Generated-1');
    press('#go');
    $('[data-pw]').type = 'text';
    await pass(3000);
    $('main').remove();
    await pass(5000);
    assert.deepEqual(s.log, [], label);
  }
});

test('a spinner in place of the form, then the form again with an error: refused', async () => {
  setup(`<div id="box"><form>${FORM()}</form></div>`, { kind: 'change' });
  type('[data-pw]', 'Wrong-1');
  press('#go');
  const html = $('#box').innerHTML;
  $('#box').innerHTML = '<p>Loading</p>';
  await pass(1000);
  $('#box').innerHTML = `${html}<p role="alert" class="error">Wrong password</p>`;
  answer();
  await pass(5000);
  assert.deepEqual(s.log.filter((x) => x.startsWith('used')), []);
});

for (const gone of ['hidden', 'removed']) {
  for (const wait of [700, 1200, 1600, 3000]) {
    test(`"Stay signed in?" answered ${wait} ms after the sign-in, the form ${gone}: the login was used`, async () => {
      for (const next of ['<button type="button" id="no">No</button>', '<button type="button" id="no">Not now</button>', '<button type="button" id="no">Skip for now</button>',
        '<button type="button" id="no">Maybe later</button>', '<a id="no" href="/inbox">Inbox</a>']) {
        for (const answered of [false, true]) {
          setup(`<main><div id="step"><input name="user"><input data-pw type="password" name="pw"><button id="go">Sign in</button></div><div id="next" hidden><p>Stay signed in?</p>${next}<button>Yes</button></div></main>`);
          type('[data-pw]', 'secret');
          press('#go');
          await pass(300);
          if (answered) answer();
          if (gone === 'hidden') $('#step').hidden = true; else $('#step').remove();
          $('#next').hidden = false;
          await pass(wait - 300);
          s.action = Date.now();
          press('#no');
          await pass(6000);
          assert.deepEqual(s.log, ['send :secret', 'used id1'], `${next} ${answered}`);
          s.capture.stop();
        }
      }
    });
  }
}

for (const wait of [700, 1200, 1600, 3000]) {
  test(`the server answers after ${wait} ms: a form still shown until then is judged by the answer`, async () => {
    for (const refused of [true, false]) {
      setup(`<form>${FORM()}</form><div id="m"></div>`, { kind: 'login' });
      type('[data-pw]', 'secret');
      press('#go');
      await pass(wait);
      assert.deepEqual(s.log, ['send :secret'], 'not before');
      answer();
      if (refused) $('#m').innerHTML = '<p class="error">Wrong password</p>'; else $('form').hidden = true;
      await pass(6000);
      assert.equal(s.log.at(-1), refused ? 'drop id1' : 'used id1');
      s.capture.stop();
    }
  });
}

test('"Cancel" beside a form that is still shown gives the login up', async () => {
  setup(`<form>${FORM('<button id="go">Save</button><button type="button" id="no">Cancel</button>')}</form>`, { kind: 'change' });
  type('[data-pw]', 'secret');
  press('#go');
  await pass(700);
  press('#no');
  $('form').remove();
  await pass(6000);
  assert.deepEqual(s.log, ['send :secret', 'drop id1']);
});

test('a page is not scanned again for presses once the login is over, and once per press before', async () => {
  setup(`<button id="app">Open</button><form>${FORM()}</form>`);
  type('[data-pw]', 'secret');
  s.rescans = 0;
  press('#go');
  assert.ok(s.rescans <= 1, `${s.rescans} scans for one press`);
  $('form').remove();
  await pass(3000);
  s.rescans = 0;
  for (let i = 0; i < 10; i++) press('#app');
  assert.equal(s.rescans, 0);
});
