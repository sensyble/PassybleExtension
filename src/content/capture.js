// When a typed login counts as used. The user's action comes first (a submit, Enter, a press on something that can be
// pressed), and then what the page did with the password field afterwards decides: gone, or emptied after a request.
// Until then the password stays in this frame's memory, except after a clear submit, which the background gets at once
// because the page may be about to be left. Rules and limits: README, "Save / update".

// Only a hint, on top of a button's place and type: a button with one of these words sends the form.
export const SUBMIT_TEXT_RE = /(log ?in|sign ?in|log ?on|continue|next|submit|sign ?up|register|create|save|change|update|confirm|verify|weiter|anmelden|einloggen|speichern|connexion|se connecter|suivant|continuer|entrar|siguiente|iniciar|accedi|avanti|inloggen|volgende|zaloguj|dalej|войти|далее|ログイン|次へ|登录|下一步|로그인|다음)/i;
// What closes or leaves a form, as the whole text of the button.
const LEAVE_TEXT_RE = /^(x|×|✕|✖|cancel|close|back|go back|dismiss|skip|not now|clear|reset|abbrechen|schließen|zurück|überspringen|annuler|fermer|retour|ignorer|passer|cancelar|cerrar|volver|atrás|omitir|fechar|voltar|pular|annulla|chiudi|indietro|salta|annuleren|sluiten|terug|anuluj|zamknij|wstecz|отмена|закрыть|назад|キャンセル|閉じる|戻る|スキップ|取消|关闭|返回|跳过|취소|닫기|뒤로|건너뛰기|batal|tutup|kembali|lewati|रद्द करें|बंद करें|वापस|छोड़ें)$/i;
// "Continue with Google": another way in, so the password typed here is not used.
const OTHER_WAY_RE = /\b(with|mit|avec|con|com|met|dengan)\b.{0,12}\b(google|apple|facebook|microsoft|github|linkedin|amazon|passkey|sso)\b|(google|apple|facebook|microsoft|github|line)\s?(で|로|으로|से|के साथ)/i;
const AUTH_PATH_RE = /(log[-_ ]?in|sign[-_ ]?in|sign[-_ ]?up|regist|forgot|recover|reset|join|create[-_ ]?account)/i;
const AUTH_REQUEST_RE = /(auth|log[-_]?in|sign|session|token|account|user|passw|regist|identity|join)/i;

const PRESSABLE = 'button, input[type=submit], input[type=image], input[type=button], input[type=reset], [role=button], [role=link], [role=tab], a, summary, [onclick]';
const NEAR_LEVELS = 8;
const NEAR_INPUTS = 8;
const NEAR_TEXT = 3000;
/** When the field is looked at again after the action; the page's own changes (the scan) come on top. */
const CHECKS_MS = [300, 800, 1700, 3000, 5000, 8000, 12_000, 16_000, 20_000, 25_000, 30_000, 40_000, 50_000, 60_000, 300_001];
/** How long a clear submit waits for its outcome in this frame (the background keeps it as long), and any other action. */
const LIFE_MS = 300_000;
const HOLD_MS = 60_000;
/** A page left this soon after such an action was left by it. */
const LEFT_BY_MS = 10_000;
/** An emptied field, or an error, has to stay this long: some pages empty it and go on. */
const SETTLE_MS = 1500;
const RANK = { weak: 0, likely: 1, strong: 2 };

const parentAcross = (node) => node?.parentNode || node?.host || null;

function contains(box, el) {
  for (let n = el; n; n = parentAcross(n)) if (n === box) return true;
  return false;
}

/** Whether `b` comes after `a` in the document, through shadow roots. */
function follows(a, b) {
  const up = (node) => { const list = []; for (let n = node; n; n = parentAcross(n)) list.unshift(n); return list; };
  const [x, y] = [up(a), up(b)];
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  if (i >= x.length || i >= y.length) return false;
  // Their first own ancestors have the same parent; a host's shadow root counts as standing before its children.
  return !!(x[i].compareDocumentPosition(y[i]) & 4) && !(x[i].compareDocumentPosition(y[i]) & 1);
}

const typeOf = (el) => (el.getAttribute('type') || '').toLowerCase();

/** What stays the same when a framework makes a field anew: its name, id or label words, without generated numbers. */
export function fieldKey(el) {
  if (!el) return '';
  const raw = el.getAttribute('name') || el.id || el.getAttribute('autocomplete') || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '';
  return raw.toLowerCase().replace(/[:\d]+/g, '').trim().slice(0, 80);
}

/** The words of a button: its text, value, label, id and name. */
function wordsOf(btn) {
  return `${btn.textContent || ''} ${btn.getAttribute('value') || ''} ${btn.getAttribute('aria-label') || ''} ${btn.id || ''} ${btn.getAttribute('name') || ''}`;
}

const isSubmitType = (btn) => ['submit', 'image'].includes(typeOf(btn)) || (btn.localName === 'button' && !typeOf(btn) && !!btn.form);

/** The element a press on `target` is for, or null. Everything else needs the pointer cursor. */
export function pressable(target) {
  if (target?.nodeType !== 1 || target.closest?.('label, select, textarea, option') || (target.localName === 'input' && !target.matches(PRESSABLE))) return null;
  const el = target.closest?.(PRESSABLE);
  if (el) return el;
  try { return target.ownerDocument.defaultView.getComputedStyle(target).cursor === 'pointer' ? target : null; } catch { return null; }
}

function near(field, btn) {
  const form = field.form;
  if (form && (btn.form === form || contains(form, btn))) return true;
  let box = parentAcross(field);
  for (let i = 0; i < NEAR_LEVELS && box; i++, box = parentAcross(box)) {
    if (!contains(box, btn)) continue;
    return !!box.querySelectorAll && box.querySelectorAll('input:not([type=hidden])').length <= NEAR_INPUTS && (box.textContent || '').length <= NEAR_TEXT;
  }
  return false;
}

/** Another address than this page's: a real link, no button in a link's clothes. */
function otherPage(btn) {
  if (btn.localName !== 'a' || !btn.getAttribute('href')) return null;
  try {
    const [to, here] = [new URL(btn.href), btn.ownerDocument.defaultView.location];
    return /^https?:$/.test(to.protocol) && (to.origin !== here.origin || to.pathname !== here.pathname || to.search !== here.search) ? to : null;
  } catch { return null; }
}

/** A press on `btn` with `field` filled in: 'strong' (sends the form), 'likely', 'weak', 'leave' or null. */
export function pressMeans(btn, field) {
  const words = wordsOf(btn);
  const says = SUBMIT_TEXT_RE.test(words);
  const text = (btn.textContent || btn.getAttribute('value') || '').trim();
  const link = otherPage(btn);
  const closeBy = near(field, btn);
  if (link && (!says || AUTH_PATH_RE.test(link.pathname))) return 'leave';
  if (typeOf(btn) === 'reset' || LEAVE_TEXT_RE.test(text) || LEAVE_TEXT_RE.test((btn.getAttribute('aria-label') || '').trim())) return closeBy ? 'leave' : null;
  if (btn.getAttribute('role') === 'tab') return closeBy ? 'leave' : null;
  if (closeBy && OTHER_WAY_RE.test(text)) return 'leave';
  const after = follows(field, btn);
  const submits = isSubmitType(btn);
  if (submits && field.form && btn.form && btn.form !== field.form) return null; // another form's own
  if (submits && closeBy) return 'strong';
  // "Create an account" beside the form's own "Sign in".
  const main = field.form && [...field.form.elements].some((el) => el !== btn && isSubmitType(el));
  const second = main || (says && !field.form && closeBy && earlierButton(field, btn));
  if (second || !after) return 'weak';
  if (says) return 'strong';
  return closeBy ? 'likely' : 'weak';
}

/** Whether a button with the words of a submit stands between the field and `btn`. */
function earlierButton(field, btn) {
  const root = btn.getRootNode();
  const list = [...(root.querySelectorAll?.('button, input[type=button], input[type=submit], [role=button]') || [])].slice(0, 60);
  return list.some((el) => el !== btn && !contains(el, btn) && follows(field, el) && follows(el, btn) && SUBMIT_TEXT_RE.test(wordsOf(el)));
}

// A sign-up or a password change says "Done" in an alert too.
const ERRORS = '[aria-invalid=true], [class*=error i], [class*=invalid i], [class*=danger i]';

/**
 * `read(group)`: `{ field, username, password, kind, ... }` of a group to save, or null. `send(capture)` hands it to the
 * background and gives its id, `drop(id)` takes it back, `identify(group)` tells the username of a step without a
 * password, `used(id)`: that login was used, ask about it. `lastAction()`: when the user last pressed something.
 */
export function createCapture({ doc, isVisible, groups, groupOf, rescan, read, send, drop, identify, used, enabled, isOwn, isPassword, lastAction = () => 0, now = () => Date.now() }) {
  const view = doc.defaultView;
  let typed = null;      // { el, key } of the password field the user typed into last
  let named = null;      // the username field the user typed into last
  let pending = null;    // the login of the last action, until it was used or not
  let timer = 0;
  let soon = 0;

  /** The errors on the page. */
  const errors = (kind) => {
    const found = new Set();
    for (const el of [...doc.querySelectorAll(kind === 'login' ? `[role=alert], ${ERRORS}` : ERRORS)].slice(0, 30)) {
      const text = (el.textContent || '').trim();
      if ((text || el.localName === 'input') && !isOwn(el) && isVisible(el)) found.add(text ? text.slice(0, 200) : `field ${fieldKey(el)}`);
    }
    return found;
  };

  function forget() {
    clearTimeout(timer);
    clearTimeout(soon);
    pending?.watch?.disconnect();
    if (pending) pending.capture = null;
    pending = null;
  }

  /** The user gave this one up, or it was wrong: nobody is asked about it. */
  function abandon() {
    const p = pending;
    forget();
    if (p?.sent) p.sent.then((id) => { if (id) drop(id); }, () => {});
  }

  function schedule(p) {
    clearTimeout(timer);
    if (p.next >= CHECKS_MS.length) return; // from here on only when the page changes
    timer = setTimeout(() => { if (pending === p) { p.next++; check(); if (pending === p) schedule(p); } }, Math.max(0, CHECKS_MS[p.next] - (now() - p.at)));
  }

  /** Requests the page made after the action and that are answered now. Only watched while a login waits. */
  function watchRequests(p) {
    const Observer = view.PerformanceObserver;
    if (typeof Observer !== 'function') return null;
    try {
      const since = view.performance.now();
      const watch = new Observer((list) => {
        for (const e of list.getEntries()) {
          if (e.startTime < since - 50 || !['fetch', 'xmlhttprequest'].includes(e.initiatorType)) continue;
          let url;
          try { url = new URL(e.name); } catch { continue; }
          const site = (host) => host.split('.').slice(-2).join('.');
          if (site(url.hostname) === site(view.location.hostname) || AUTH_REQUEST_RE.test(url.hostname + url.pathname)) p.answered = now();
        }
        if (p.answered && pending === p) again(p);
      });
      watch.observe({ type: 'resource' });
      return watch;
    } catch { return null; }
  }

  function hand(p) {
    p.sent ??= Promise.resolve(send(p.capture)).catch(() => null);
    return p.sent;
  }

  /** After the user's action on `group`: `strength` as `pressMeans`. False when there is nothing to save. */
  function act(group, strength, early = false) {
    if (!enabled() || !group) return false;
    if (!group.passwords.length) {
      if (!early && strength !== 'weak') identify(group);
      return true;
    }
    const capture = read(group);
    if (!capture) return false;
    const { field: el, ...values } = capture;
    // Until the click is there, a press is no submit yet.
    if (early && strength === 'strong') strength = 'likely';
    // Pointer down, click and submit are one action, and a lesser one (a press elsewhere) doesn't replace a clear submit.
    const same = pending && !pending.refused && ['password', 'username', 'kind'].every((k) => pending.capture[k] === values[k]);
    if (!same) {
      forget();
      pending = { el, key: fieldKey(el), capture: values, strength, answered: 0, sent: null, off: 0 };
      pending.watch = watchRequests(pending);
    }
    if (!same || strength === 'strong' || RANK[strength] > RANK[pending.strength]) {
      Object.assign(pending, { strength, at: now(), next: 0, errors: errors(values.kind) });
      schedule(pending);
    }
    if (strength === 'strong') hand(pending);
    return true;
  }

  /** The field as the page has it now: 'there', 'emptied' or 'gone'. A field made anew is the same one. */
  function look(p, fresh) {
    const holds = (el) => (el.value ? 'there' : 'emptied');
    if (p.el.isConnected && isPassword(p.el) && fieldKey(p.el) === p.key && isVisible(p.el)) return holds(p.el);
    if (!fresh) rescan();
    const shown = groups().flatMap((g) => g.passwords.map((x) => ({ el: x.el, isNew: g.newPasswords.includes(x.el) })));
    const next = shown.find((x) => x.el.value === p.capture.password)
      || shown.find((x) => fieldKey(x.el) === p.key && x.isNew === (p.capture.kind !== 'login'));
    if (!next) return 'gone';
    p.el = next.el;
    p.key = fieldKey(next.el);
    return holds(next.el);
  }

  const over = (p) => p.refused && lastAction() > p.off;

  /** Decides about the waiting login. `fresh`: the page was just scanned. */
  function check({ fresh = false } = {}) {
    const p = pending;
    if (!p) return;
    const age = now() - p.at;
    if (age > (p.strength === 'strong' ? LIFE_MS : HOLD_MS)) { forget(); return; }
    const state = look(p, fresh);
    if (state === 'gone') {
      if (over(p)) forget();
      else if (p.strength !== 'weak' || p.answered) finish(p);
      return;
    }
    const answered = p.answered && now() - p.answered >= SETTLE_MS;
    const failed = [...errors(p.capture.kind)].some((text) => !p.errors.has(text));
    if (state === 'emptied' && p.capture.kind !== 'login' && !failed) {
      // A sign-up or a password change that worked, with the form still there.
      if (answered) finish(p);
      else if (p.answered) again(p);
      return;
    }
    if (!failed && !(state === 'emptied' && answered)) { if (!p.refused) p.off = 0; return; }
    // Refused: the form is back, with an error or empty. Only a page that goes on by itself is still believed.
    if (p.refused) return;
    p.off ||= now();
    if (now() - p.off < SETTLE_MS) { again(p); return; }
    if (p.sent) p.sent.then((id) => { if (id) drop(id); }, () => {});
    p.refused = true;
    p.sent = null;
  }

  function again(p) {
    clearTimeout(soon);
    soon = setTimeout(() => { if (pending === p) check(); }, 300);
  }

  /** The field the user typed the password into, also when the page has made it anew since. */
  function typedField() {
    if (!typed) return null;
    if (!typed.el.isConnected || !isPassword(typed.el)) {
      const next = groups().flatMap((g) => g.passwords).find((x) => fieldKey(x.el) === typed.key && x.el.value);
      if (!next) return null;
      typed = { el: next.el, key: typed.key };
    }
    return typed.el.value && groupOf(typed.el) ? typed.el : null;
  }

  function finish(p) {
    const sent = hand(p);
    forget();
    sent.then((id) => { if (id) used(id); }, () => {});
  }

  return {
    /** Trusted typing (or a paste, or a password Passyble generated) in `field`. */
    input(field) {
      if (isPassword(field)) {
        typed = { el: field, key: fieldKey(field) };
        if (!pending) return;
        check();
        if (pending) abandon(); // the last try didn't work, or isn't over: this one counts now
      } else if (groupOf(field)?.username === field) named = field;
    },
    /** A press (`early`: the pointer went down, a click may follow). True when it is dealt with. */
    press(target, { early = false } = {}) {
      if (!typed && !named && !pending) return false;
      const btn = pressable(target);
      if (!btn || isOwn(btn)) return false;
      if (typed) rescan();
      const field = typedField();
      if (field) {
        const means = pressMeans(btn, field);
        if (means === 'leave') { if (!early) abandon(); return true; }
        return !!means && act(groupOf(field), means, early);
      }
      if (pending && !early) check({ fresh: !!typed });
      if (pending?.el.isConnected) {
        if (!early && pressMeans(btn, pending.el) === 'leave') abandon();
        return false;
      }
      if (early || !named?.isConnected || !named.value) return false;
      if (!typed) rescan();
      const group = groupOf(named);
      const means = group && !group.passwords.length ? pressMeans(btn, named) : null;
      if (means && means !== 'leave') act(group, means);
      return means === 'leave';
    },
    act,
    check,
    /** The page is being left: a login used by leaving it goes to the background now. True when one is on its way. */
    leaving() {
      const p = pending;
      if (!p) return false;
      const age = now() - p.at;
      if (!over(p) && !p.sent && (p.strength === 'weak' ? p.answered : age < LEFT_BY_MS || p.answered)) hand(p);
      const sent = !!p.sent;
      forget();
      return sent;
    },
    get waiting() { return !!pending; },
    stop: forget,
  };
}
