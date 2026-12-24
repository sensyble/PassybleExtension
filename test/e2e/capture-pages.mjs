// Pages for capture.e2e.mjs: sign-ins, sign-ups and password changes as single page applications and in steps, most
// with a button whose words say nothing. `/cap/<name>` is a page, `/cap-api?ms=&status=` answers after that time.

const LIB = `
const $ = (s, r = document) => r.querySelector(s);
const view = (html, on = {}) => {
  $('#app').innerHTML = html;
  for (const [sel, [type, fn]] of Object.entries(on)) $(sel).addEventListener(type, fn);
};
const api = (what, { ms = 100, status = 200 } = {}) => fetch('/cap-api/' + what + '?ms=' + ms + '&status=' + status, { method: 'POST', body: '{}' });
const home = () => view('<h1>Welcome back</h1><p>Your boards</p><button id="new">New board</button>');
`;

const ARROW = '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 8h9M8 4l4 4-4 4" stroke="black" fill="none"/></svg>';
const PW = (id = 'pw', more = 'autocomplete="current-password"') => `<input id="${id}" type="password" name="${id}" ${more}>`;
const EMAIL = '<label>Email <input id="email" type="email" name="email" autocomplete="username"></label>';
const NEW = 'autocomplete="new-password"';

const PAGES = {
  // React-like: no form, every key renders the view again with the value from the state, an icon button.
  react: `<div id="app"></div><script>${LIB}
    const state = { email: '', pw: '', busy: false };
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    view('<h1>Sign in</h1><label>Email <input id="email" name="email" autocomplete="username"></label><label>Password <input id="pw" type="password"></label><button id="go" aria-label="Go">${ARROW}</button>');
    const render = () => { for (const k of ['email', 'pw']) setValue.call($('#' + k), state[k]); $('#go').disabled = state.busy; };
    for (const k of ['email', 'pw']) $('#' + k).addEventListener('input', (e) => { state[k] = e.target.value; render(); });
    $('#go').addEventListener('click', async () => { state.busy = true; const s = { ...state }; state.pw = ''; render(); await api('login', { ms: 300 }); home(); });
  </script>`,

  // Vue-like: a clickable div, and the fields are made anew (with their values) while the request runs.
  vue: `<div id="app"></div><script>${LIB}
    const form = (email, pw) => {
      view('<h1>Log in</h1>${EMAIL}<label>Password ${PW()}</label><div id="go" style="cursor:pointer;width:80px">OK</div>', { '#go': ['click', go] });
      $('#email').value = email; $('#pw').value = pw;
    };
    async function go() {
      const [email, pw] = [$('#email').value, $('#pw').value];
      form(email, pw);
      await api('login', { ms: 1500 });
      home();
    }
    form('', '');
  </script>`,

  // Identifier first, in one document.
  idfirst: `<div id="app"></div><script>${LIB}
    view('<h1>Sign in</h1>${EMAIL}<button id="go">${ARROW}</button>', { '#go': ['click', () => {
      view('<h1>Welcome</h1><label>Password ${PW()}</label><button id="go2">${ARROW}</button>', { '#go2': ['click', async () => { await api('login'); home(); }] });
    }] });
  </script>`,

  // A password change that shows a spinner in place of its form; `?ok` works, else the form comes back with an error.
  'change-dialog': `<div id="app"></div><script>${LIB}
    const form = (error) => view('<h1>Change password</h1><form><label>Current password ${PW('old')}</label><label>New password ${PW('npw', NEW)}</label><button id="no" type="button">Discard</button><button id="go">Update password</button></form>' + (error ? '<p role="alert" class="error">The current password is wrong</p>' : ''), {
      form: ['submit', async (e) => { e.preventDefault(); view('<p>Saving</p>'); await api('change', { ms: 900 }); if (location.search === '?ok') view('<p>Your settings</p>'); else form(true); }],
      '#no': ['click', () => view('<p>Your settings</p>')],
    });
    form();
  </script>`,

  // The same over two pages, each left by a script.
  'id-page1': `<h1>Sign in</h1>${EMAIL}<button id="go" onclick="location.href='/cap/id-page2'">${ARROW}</button>`,
  'id-page2': `<h1>Welcome</h1><label>Password ${PW()}</label><button id="go" onclick="location.href='/cap/home'">${ARROW}</button>`,

  // Sign-up in three steps: the address, the code, the password.
  signup3: `<div id="app"></div><script>${LIB}
    const pw = () => view('<h1>Choose a password</h1><label>Password ${PW('npw', NEW)}</label><button id="go">Get started</button>', { '#go': ['click', async () => { await api('signup'); home(); }] });
    const code = () => view('<h1>Check your inbox</h1><p>We sent you a verification code.</p><input id="code" name="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code"><button id="go">OK</button>', { '#go': ['click', pw] });
    view('<h1>Create your account</h1>${EMAIL}<button id="go">OK</button>', { '#go': ['click', code] });
  </script>`,

  // The password first, then the profile: nothing goes to the server in between, and the whole body is replaced.
  'pw-profile': `<div id="app"></div><script>${LIB}
    view('<h1>Create your account</h1>${EMAIL}<label>Password ${PW('npw', NEW)}</label><button id="go">Let\\'s go</button>', { '#go': ['click', () => {
      const body = document.createElement('body');
      body.innerHTML = '<div id="app"><h1>Your profile</h1><label>Full name <input id="name" name="fullname"></label><button>Finish</button></div>';
      document.body.replaceWith(body);
    }] });
  </script>`,

  // The password first, then the address.
  'pw-email': `<div id="app"></div><script>${LIB}
    view('<h1>Create your account</h1><label>Password ${PW('npw', NEW)}</label><button id="go">OK</button>', { '#go': ['click', () => {
      view('<h1>Create your account</h1>${EMAIL}<button id="go">Done</button>', { '#go': ['click', async () => { await api('signup'); home(); }] });
    }] });
  </script>`,

  // The password and its confirmation on steps of their own.
  confirm: `<div id="app"></div><script>${LIB}
    view('<h1>Create your account</h1>${EMAIL}<label>Password ${PW('npw', NEW)}</label><button id="go">OK</button>', { '#go': ['click', () => {
      view('<h1>Create your account</h1><label>Confirm your password ${PW('again', NEW)}</label><button id="go">OK</button>', { '#go': ['click', async () => { await api('signup'); home(); }] });
    }] });
  </script>`,

  // A sign-in in a frame of the same site, taken away once it worked.
  frame: `<h1>Shop</h1><div id="box"><iframe id="login" src="/cap/frame-login" style="width:420px;height:260px"></iframe></div>
    <script>addEventListener('message', (e) => { if (e.data === 'signed-in') document.querySelector('#box').remove(); });</script>`,
  'frame-login': `<div id="app"></div><script>${LIB}
    view('<h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="go">Log in</button>', { '#go': ['click', async () => { await api('login', { ms: 400 }); parent.postMessage('signed-in', '*'); }] });
  </script>`,
  // The frame stays and shows something else.
  'frame-stays': '<h1>Shop</h1><iframe id="login" src="/cap/idfirst" style="width:420px;height:260px"></iframe>',

  // An open shadow root around the form.
  shadow: `<x-login></x-login><script>${LIB}
    customElements.define('x-login', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="go">${ARROW}</button>';
        root.querySelector('#go').addEventListener('click', async () => { await api('login', { ms: 300 }); root.innerHTML = '<h1>Welcome back</h1>'; });
      }
    });
  </script>`,

  // An answer after 20 s.
  slow: `<div id="app"></div><script>${LIB}
    view('<form id="f"><h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="go">Sign in</button></form>', { '#f': ['submit', async (e) => { e.preventDefault(); await api('login', { ms: 20000 }); home(); }] });
  </script>`,

  // A wrong password: an error, and the field made anew and empty.
  wrong: `<div id="app"></div><script>${LIB}
    const form = (email, error) => {
      view('<form id="f"><h1>Sign in</h1>' + (error ? '<p class="error">Wrong password</p>' : '') + '${EMAIL}<label>Password ${PW()}</label><button id="go">Sign in</button><a id="forgot" href="/cap/forgot">Forgot your password?</a></form>', { '#f': ['submit', async (e) => {
        e.preventDefault();
        const email = $('#email').value;
        await api('login', { ms: 300, status: 401 });
        form(email, true);
      }] });
      $('#email').value = email;
    };
    form('', false);
  </script>`,
  forgot: '<h1>Reset your password</h1><p>We send you a link.</p>',
  // The same with a page for every try.
  'wrong-page': `<form method="post" action="/cap/wrong-page"><h1>Sign in</h1><p class="error">Wrong password</p>${EMAIL}<label>Password ${PW()}</label><button id="go">Sign in</button></form><a id="forgot" href="/cap/forgot">Forgot your password?</a>`,

  // Half a password typed, then the dialog closed, or the page left by a link.
  abandon: `<div id="app"></div><nav><a id="home" href="/cap/home">Home</a></nav><script>${LIB}
    view('<div role="dialog"><button id="x" aria-label="Close">x</button><h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="go">Log in</button> <button id="cancel">Cancel</button></div>',
      { '#x': ['click', home], '#cancel': ['click', home], '#go': ['click', home] });
  </script>`,

  // Sign-up: the page empties the field and keeps the form.
  empties: `<div id="app"></div><script>${LIB}
    view('<h1>Create your account</h1>${EMAIL}<label>Password ${PW('npw', NEW)}</label><button id="go">OK</button><p id="note"></p>', { '#go': ['click', async () => {
      $('#npw').value = ''; await api('signup', { ms: 300 }); $('#note').textContent = 'Check your inbox.'; }] });
  </script>`,

  // Change password: the form stays, emptied.
  change: `<div id="app"></div><script>${LIB}
    view('<h1>Change password</h1><label>Current password ${PW('old')}</label><label>New password ${PW('npw', NEW)}</label><label>Repeat it ${PW('npw2', NEW)}</label><button id="go">OK</button><p id="note"></p>', { '#go': ['click', async () => {
      await api('password', { ms: 300 }); for (const id of ['old', 'npw', 'npw2']) $('#' + id).value = ''; $('#note').textContent = 'Done.'; }] });
  </script>`,

  // "Sign in" and "Sign up" as tabs of one component.
  tabs: `<div id="app"></div><script>${LIB}
    const show = (up) => view('<div><button id="in">Sign in</button><button id="up">Sign up</button></div>' + (up
      ? '${EMAIL}<label>Password ${PW('npw', NEW)}</label><button id="go">OK</button>' : '${EMAIL}<label>Password ${PW()}</label><button id="go">OK</button>'),
    { '#in': ['click', () => show(false)], '#up': ['click', () => show(true)], '#go': ['click', async () => { await api('login'); home(); }] });
    show(false);
  </script>`,

  // A form a script sends.
  script: `<form id="f" method="post" action="/cap/home"><h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><div id="go" role="button" onclick="document.getElementById('f').submit()">${ARROW}</div></form>`,

  // The button acts as the mouse goes down, and is gone before the click.
  press: `<div id="app"></div><script>${LIB}
    view('<h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="go">Log in</button>', { '#go': ['mousedown', async () => { home(); await api('login'); }] });
  </script>`,

  // "Show password" makes it a text field.
  toggle: `<div id="app"></div><script>${LIB}
    view('<h1>Sign in</h1>${EMAIL}<label>Password ${PW()}</label><button id="eye" type="button">Show</button><button id="go">OK</button>',
      { '#eye': ['click', () => { $('#pw').type = 'text'; }], '#go': ['click', async () => { await api('login'); home(); }] });
  </script>`,

  // Two forms and the buttons outside of both; the page after it has a sign-in form of its own in the header.
  two: `<form id="news"><input name="newsletter" type="email" placeholder="Newsletter"></form><form id="a"><h2>Sign in</h2>${EMAIL}<label>Password ${PW()}</label></form>
    <form id="b"><h2>Create an account</h2><label>Email <input id="email2" type="email" name="email2"></label><label>Password ${PW('npw', NEW)}</label></form>
    <button id="goa" onclick="location.href='/cap/header'">Go</button>`,
  header: `<header><form action="/other"><input name="partner" autocomplete="username" placeholder="Partner id"><input name="partner-key" type="password" autocomplete="current-password"><button>Partner sign in</button></form></header><h1>Your orders</h1>`,

  home: '<h1>Welcome back</h1><p>Your boards</p>',

  // The user generates a password into it and never sends it.
  generate: `<form id="f" onsubmit="return false"><h1>Create your account</h1>${EMAIL}<label>Password ${PW('npw', NEW)}</label><label>Repeat it ${PW('npw2', NEW)}</label><button>Create account</button></form>`,
  // The password first, the address on the next step.
  'generate-first': `<div id="app"></div><script>${LIB}
    view('<h1>Create your account</h1><label>Password ${PW('npw', NEW)}</label><button id="go">OK</button>', { '#go': ['click', () => {
      view('<h1>Create your account</h1>${EMAIL}<button id="go">Done</button>', { '#go': ['click', async () => { await api('signup'); home(); }] });
    }] });
  </script>`,
};

/** Answers `/cap/...` and `/cap-api/...`; false for every other address. */
export function capturePages(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/cap-api/')) {
    req.resume();
    setTimeout(() => {
      res.writeHead(Number(url.searchParams.get('status')) || 200, { 'content-type': 'application/json' });
      res.end('{}');
    }, Number(url.searchParams.get('ms')) || 0);
    return true;
  }
  const html = url.pathname.startsWith('/cap/') ? PAGES[url.pathname.slice(5)] : null;
  if (!html) return false;
  req.resume();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Demo</title><style>label{display:block;margin:8px}input{width:220px;height:28px}</style></head><body>${html}</body></html>`);
  return true;
}
