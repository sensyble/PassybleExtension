// When a typed login counts as used. The user's action comes first (a submit, Enter, a press on something that can be
// pressed), and then what the page did with the password field afterwards decides: gone, or emptied after a request.
// Until then the password stays in this frame's memory, except after a clear submit, which the background gets at once
// because the page may be about to be left. Rules and limits: README, "Save / update".

// Only a hint, on top of a button's place and type: a button with one of these words sends the form.
export const SUBMIT_TEXT_RE = /(log ?in|sign ?in|log ?on|continue|next|submit|sign ?up|register|create|save|change|update|confirm|verify|weiter|anmelden|einloggen|speichern|connexion|se connecter|suivant|continuer|entrar|siguiente|iniciar|accedi|avanti|inloggen|volgende|zaloguj|dalej|войти|далее|ログイン|次へ|登录|下一步|로그인|다음)/i;
// What closes or leaves a form, as the whole text of the button (lower case, without punctuation).
const LEAVE_WORDS = [
  'x|×|✕|✖|cancel|close|back|go back|dismiss|skip|skip for now|not now|clear|reset|discard|discard changes|do ?n[o\']t save|never ?mind|later|maybe later|do it later|remind me later|ask me later|no|no thanks|no thank you',
  'abbrechen|schließen|zurück|überspringen|verwerfen|änderungen verwerfen|nicht speichern|nicht jetzt|jetzt nicht|später|vielleicht später|nein|nein danke',
  'annuler|fermer|retour|ignorer|passer|abandonner|abandonner les modifications|ne pas enregistrer|pas maintenant|plus tard|peut-être plus tard|non|non merci',
  'cancelar|cerrar|volver|atrás|omitir|descartar|descartar cambios|no guardar|ahora no|más tarde|quizás? más tarde|tal vez más tarde|no gracias',
  'fechar|voltar|pular|descartar alterações|não salvar|agora não|mais tarde|talvez mais tarde|não|não obrigad[oa]',
  'annulla|chiudi|indietro|salta|scarta|non salvare|non ora|più tardi|forse più tardi|no grazie',
  'annuleren|sluiten|terug|verwerpen|niet opslaan|niet nu|misschien later|nee|nee bedankt',
  'anuluj|zamknij|wstecz|odrzuć|nie zapisuj|nie teraz|później|może później|nie|nie dziękuję',
  'отмена|закрыть|назад|отменить|не сохранять|не сейчас|позже|нет|нет спасибо',
  'キャンセル|閉じる|戻る|スキップ|破棄|破棄する|変更を破棄|保存しない|後で|あとで|また後で|今はしない|やめる|いいえ|結構です',
  '取消|关闭|返回|跳过|放弃|放弃更改|丢弃|不保存|稍后|稍后再说|以后再说|下次再说|暂不|不用了|不用了谢谢|不谢谢|關閉|跳過|放棄|捨棄|不儲存|稍後|稍後再說|以後再說',
  '취소|닫기|뒤로|건너뛰기|버리기|변경 ?사항 버리기|변경 ?사항 취소|저장 ?안 ?함|저장하지 않음|나중에|나중에 하기|다음에|다음에 하기|아니요|아니오|괜찮습니다|괜찮아요',
  'batal|tutup|kembali|lewati|buang|buang perubahan|jangan simpan|jangan sekarang|nanti|nanti saja|mungkin nanti|lain kali|abaikan|tidak|tidak terima kasih',
  'रद्द करें|बंद करें|वापस|छोड़ें|खारिज करें|बदलाव खारिज करें|सेव न करें|अभी नहीं|बाद में|शायद बाद में|रहने दें|नहीं|नहीं धन्यवाद',
];
const LEAVE_TEXT_RE = new RegExp(`^(${LEAVE_WORDS.join('|')})$`, 'i');
// The eye in or beside a password field.
const SHOW_TEXT_RE = /\b(show|hide|reveal|toggle|view|unmask|mask)\b.{0,16}(pass|pw)|^(show|hide|reveal|view)$|(pass|pw)[\w ]{0,8}[-_ ]?(toggle|visib|eye|reveal)|(anzeigen|einblenden|ausblenden|verbergen)$|^(afficher|masquer|mostrar|ocultar|mostra|nascondi|toon|tonen|verberg|pokaż|ukryj|показать|скрыть|tampilkan|sembunyikan)|パスワード.{0,4}表示|^(非?表示|表示する|隠す|显示|隐藏|顯示|隱藏|표시|숨기기|보기)$|(显示|隐藏|顯示|隱藏)密[码碼]|비밀번호.{0,3}(표시|숨기기|보기)|(दिखाएं|दिखाएँ|छिपाएं|छिपाएँ|छुपाएं)$/i;
// "Continue with Google": another way in, so the password typed here is not used.
const OTHER_WAY_RE = /\b(with|mit|avec|con|com|met|dengan)\b.{0,12}\b(google|apple|facebook|microsoft|github|linkedin|amazon|passkey|sso)\b|(google|apple|facebook|microsoft|github|line)\s?(で|로|으로|से|के साथ)/i;
const AUTH_PATH_RE = /(log[-_ ]?in|sign[-_ ]?in|sign[-_ ]?up|regist|forgot|recover|reset|join|create[-_ ]?account)/i;
const AUTH_REQUEST_RE = /(auth|log[-_]?in|sign|session|token|account|user|passw|regist|identity|join)/i;

const PRESSABLE = 'button, input[type=submit], input[type=image], input[type=button], input[type=reset], [role=button], [role=link], [role=tab], a, summary, [onclick]';
/** Pointer down and click of one press. */
const SAME_PRESS_MS = 1000;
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
/** A field that is gone or emptied, or an error, has to stay so this long: some pages empty it and go on. */
const SETTLE_MS = 1500;
/** A field that is gone waits no longer than this for a page that never stops asking its server. */
const GONE_MS = 4000;
const RANK = { weak: 0, likely: 1, strong: 2 };

const plain = (text) => String(text || '').toLowerCase().replace(/’/g, "'").replace(/[.,!\u2026\u3001\u3002\uFF01\uFF0C]/g, '').replace(/\s+/g, ' ')
  .replace(/^[^\p{L}\p{N}×✕✖]+|[^\p{L}\p{M}\p{N}×✕✖]+$/gu, '').replace(/^[×✕✖] (?=\p{L})/u, '');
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
  const label = btn.getAttribute('aria-label') || btn.getAttribute('title') || '';
  if (typeOf(btn) === 'reset' || LEAVE_TEXT_RE.test(plain(text)) || LEAVE_TEXT_RE.test(plain(label))) return closeBy ? 'leave' : null;
  if (!isSubmitType(btn) && [text, label, btn.id, btn.getAttribute('name')].some((s) => SHOW_TEXT_RE.test(plain(s)))) return null;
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
 * password, `used(id, sure)`: that login was used, ask about it; `sure`: after a clear submit whose outcome is settled,
 * so a login that is saved already may be updated without asking. `lastAction()`: when the user last pressed something.
 */
export function createCapture({ doc, isVisible, groups, groupOf, rescan, read, send, drop, identify, used, enabled, isOwn, isPassword, lastAction = () => 0, now = () => Date.now() }) {
  const view = doc.defaultView;
  let typed = null;      // { el, key } of the password field the user typed into last; no element once that is over
  let named = null;      // the username field the user typed into last
  let pending = null;    // the login of the last action, until it was used or not
  let timer = 0;
  let soon = 0;
  let scannedAt = 0;     // when the pointer went down: the click of that press scans no second time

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
    if (pending) { pending.capture = null; pending.el = null; }
    pending = null;
  }

  /** The user gave this one up, or it was wrong: nobody is asked about it. */
  function abandon() {
    const p = pending;
    forget();
    if (typed) typed = { el: null, key: typed.key };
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
    p.sent ??= Promise.resolve(send({ ...p.capture, strength: p.strength })).catch(() => null);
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
      pending = { el, key: fieldKey(el), capture: values, type: typeOf(el), strength, answered: 0, sent: null, off: 0, gone: 0 };
      pending.watch = watchRequests(pending);
    }
    if (!same || strength === 'strong' || RANK[strength] > RANK[pending.strength]) {
      Object.assign(pending, { strength, at: now(), next: 0, errors: errors(values.kind), gone: 0 });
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

  /** The field stayed as it was, only readable now: the button was its eye. (Many forms hide it again as they send.) */
  const wasEye = (p, state) => p.strength !== 'strong' && state === 'there' && p.el.value === p.capture.password && p.type === 'password' && typeOf(p.el) !== p.type;

  const over = (p) => p.refused && lastAction() > p.off;

  /** Decides about the waiting login. `fresh`: the page was just scanned. */
  function check({ fresh = false } = {}) {
    const p = pending;
    if (!p) return;
    const age = now() - p.at;
    if (age > (p.strength === 'strong' ? LIFE_MS : HOLD_MS)) { forget(); return; }
    const state = look(p, fresh);
    const answered = p.answered && now() - p.answered >= SETTLE_MS;
    const failed = [...errors(p.capture.kind)].some((text) => !p.errors.has(text));
    if (state === 'gone') {
      if (over(p)) { forget(); return; }
      if (p.strength === 'weak' && !p.answered) return;
      // A spinner takes the form's place too: it has to stay away, and an answer that just came may bring it back.
      p.gone ||= now();
      const away = now() - p.gone;
      if (away < SETTLE_MS || (p.answered && !answered && away < GONE_MS)) again(p);
      else finish(p, p.strength === 'strong' && !!answered && !failed);
      return;
    }
    p.gone = 0;
    if (wasEye(p, state)) { forget(); return; }
    if (state === 'emptied' && p.capture.kind !== 'login' && !failed) {
      // A sign-up or a password change that worked, with the form still there.
      if (answered) finish(p, p.strength === 'strong');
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

  /** The field the user typed the password into, also when the page has made it anew since. From the last scan. */
  function typedField() {
    if (!typed) return null;
    if (!typed.el?.isConnected || !isPassword(typed.el)) {
      const next = groups().flatMap((g) => g.passwords).find((x) => fieldKey(x.el) === typed.key && x.el.value && x.el.isConnected);
      typed = { el: next?.el || null, key: typed.key }; // an element that is gone keeps its value: not in memory here
    }
    return typed.el?.value && groupOf(typed.el) ? typed.el : null;
  }

  function finish(p, sure = false) {
    const sent = hand(p);
    forget();
    typed = null;
    sent.then((id) => { if (id) used(id, sure); }, () => {});
  }

  return {
    /** Trusted typing (or a paste, or a password Passyble generated) in `field`. */
    input(field) {
      if (isPassword(field)) {
        const p = pending;
        if (p) {
          check();
          // The next step's field: the last one is gone and went through. Else that try didn't work, or isn't over: this one counts now.
          if (pending === p && p.gone && !p.refused) finish(p);
          else if (pending === p) abandon();
        }
        typed = { el: field, key: fieldKey(field) };
      } else if (groupOf(field)?.username === field) named = field;
    },
    /** A press (`early`: the pointer went down, a click may follow). True when it is dealt with. */
    press(target, { early = false } = {}) {
      if (!typed && !named && !pending) return false;
      const btn = pressable(target);
      if (!btn || isOwn(btn)) return false;
      // One scan per press at most, and none on a page where no password was typed into a field that is still there.
      let scanned = !early && now() - scannedAt < SAME_PRESS_MS;
      scannedAt = 0;
      const scan = () => { if (!scanned) rescan(); scanned = true; if (early) scannedAt = now(); };
      if (typedField()) scan();
      const field = typedField();
      if (field) {
        const means = pressMeans(btn, field);
        if (means === 'leave') { if (!early) abandon(); return true; }
        return !!means && act(groupOf(field), means, early);
      }
      if (pending && !early) check({ fresh: scanned });
      if (pending?.el?.isConnected) {
        if (!early && pressMeans(btn, pending.el) === 'leave') abandon();
        return false;
      }
      if (early || !named?.isConnected || !named.value) return false;
      scan();
      const group = groupOf(named);
      const means = group && !group.passwords.length ? pressMeans(btn, named) : null;
      if (means && means !== 'leave') {
        // The user went on with the next step: the password before it was used. Its login first, then its name.
        if (pending?.gone && !pending.refused) finish(pending);
        act(group, means);
      }
      return means === 'leave';
    },
    act,
    check,
    /**
     * The page is being left: a login used by leaving it goes to the background now. Null, or `{ sure }` when one is on
     * its way: whether that was the clear submit itself (the next page still has to do without the form).
     */
    leaving() {
      const p = pending;
      if (!p) return null;
      const age = now() - p.at;
      if (!over(p) && !p.sent && (p.strength === 'weak' ? p.answered : age < LEFT_BY_MS || p.answered)) hand(p);
      const stayed = p.answered && !p.gone && now() - p.answered >= SETTLE_MS;
      const sure = p.strength === 'strong' && !p.refused && age < LEFT_BY_MS && lastAction() <= p.at && !stayed;
      const sent = !!p.sent;
      forget();
      typed = null;
      return sent ? { sure } : null;
    },
    get waiting() { return !!pending; },
    stop: forget,
  };
}
