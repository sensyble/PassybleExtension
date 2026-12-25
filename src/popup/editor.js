// Popup login editor: edit, add or delete a login of the current site, or open it in Passyble.
// Requests go through the background (`popup.edit-*`), which takes the page from the tab. A login found by the search
// (`any`, only for the vault in this browser) may be of another site or none: `popup.login-*`. The password and
// any scanned 2FA secret live only in this page and the form, and are cleared when the editor closes.
import { icon } from '../shared/svg-icon.js';
import { openMenu, closeMenu, menuIsOpen } from '../ui/popover.js';
import { friendlyError } from '../shared/messages.js';
import { mountPasswordOptions } from './password-options.js';
import { formatCode } from '../shared/otp-logic.js';
import { getSettings, setSettings } from '../shared/settings.js';
import { t } from '../shared/i18n.js';
import { CHECK_DEBOUNCE_MS, issueTexts, looksStrong, wantsStrongPassword } from '../shared/password-issues.js';
import { answerFirst, askConflict, askDiscard } from './form-keeper.js';
import { formMessage } from './form-message.js';
import { vaultName } from './vault-filter.js';
import { notesCounter } from './notes-counter.js';

/** A website's rule (Item.url_rules): `subdomains` is the default and is never sent as a rule. */
const RULES = ['subdomains', 'host', 'never'];
const RULE_BADGE = { host: 'editorRuleBadgeHost', never: 'editorRuleBadgeNever' };

const SITE_DEBOUNCE_MS = 150;

function siteQuery(text) {
  return String(text || '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0].toLowerCase();
}

/** A saved login with a second website or a non-default website rule (the vault alone doesn't count). */
export function hasDetails(data) {
  if (!data?.id) return false;
  const urls = Array.isArray(data.urls) ? data.urls.filter((u) => String(u || '').trim()) : [];
  const rules = Array.isArray(data.url_rules) ? data.url_rules : [];
  return urls.length > 1 || rules.some((r) => RULES.includes(r?.rule) && r.rule !== 'subdomains');
}

function ruleOf(rules, url) {
  const rule = (Array.isArray(rules) ? rules : []).find((r) => r?.url === url)?.rule;
  return RULES.includes(rule) ? rule : 'subdomains';
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}

function iconButton(name, label, onclick, extra = {}) {
  return el('button', { class: 'icon-btn', type: 'button', title: label, 'aria-label': label, onclick, ...extra }, icon(name));
}

function textButton(name, label, onclick, extra = {}) {
  const { class: cls = 'ghost', ...rest } = extra;
  return el('button', { class: `btn ${cls}`.trim(), type: 'button', onclick, ...rest }, icon(name), el('span', {}, label));
}

function box(input, ...buttons) {
  input.classList.remove('input');
  return el('div', { class: 'ed-box' }, input, ...buttons);
}

function field(label, input, ...after) {
  if (!input.hasAttribute('aria-label')) input.setAttribute('aria-label', label);
  const control = input.tagName === 'TEXTAREA' ? input : box(input, ...after);
  return el('div', { class: 'ed-field' }, el('span', { class: 'ed-label', 'aria-hidden': 'true' }, label), control);
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

const isWeb = (url) => /^https?:\/\//i.test(url);

export function mountEditor(root, { send, request = send, tab, state, snack, onClose, keeper, setHeading = () => {}, tools = null, vaults = () => [] }) {
  let firstField = null;
  let current = null; // { id|null, totp: {kind, info, value}, vault, targets } while open
  let timer = 0;
  let checkTimer = 0;
  let checkSeq = 0; // a check answered after a newer one started (or the editor closed) is dropped
  const inputs = {};
  const hints = new Map(); // website -> Promise of its sites.rule_hint
  let confirming = null; // "Move to a shared vault?" is up: its answer (Esc says no)
  let listSeq = 0;
  let nameTimer = 0;
  let nameSeq = 0; // a name answered after a newer website was typed is dropped
  const layers = []; // open over the form (the generator's options, a suggestion list): Esc closes the last first

  function drop(layer) {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
  }

  function clear() {
    if (current) keeper.pause();
    firstField = null;
    clearInterval(timer);
    timer = 0;
    clearTimeout(checkTimer);
    checkSeq++;
    clearTimeout(nameTimer);
    nameSeq++;
    hints.clear();
    confirming = null;
    layers.length = 0;
    for (const input of root.querySelectorAll('input, textarea')) input.value = '';
    root.replaceChildren();
    closeMenu();
    tools?.replaceChildren();
    current = null;
    for (const k of Object.keys(inputs)) delete inputs[k];
  }

  function close(changed, info) {
    keeper.finish();
    clear();
    onClose(changed, info);
  }

  /** Cancel, Back and Esc: asks first when something was changed. */
  async function leave() {
    const opened = current;
    if (confirming) { confirming(false); return; }
    if (answerFirst({ choice: true })) return;
    if (keeper.dirty && !(await askDiscard(root.querySelector('.ed-actions')))) return;
    if (current === opened) close(false);
  }

  /** The form's values by name, for the keeper; a 2FA code on screen is not one of them. */
  function read() {
    const { kind, value, info } = current.totp;
    return {
      title: inputs.title.value, username: inputs.username.value, password: inputs.password.value, notes: inputs.notes.value,
      urls: siteRows(),
      totp: kind === 'new' ? { kind, value, info: { issuer: info?.issuer, account: info?.account, period: info?.period } } : { kind },
      secret: inputs.totpBox.querySelector('#ed-totp-secret')?.value || '',
      ...(inputs.vault ? { vault: inputs.vault.value } : {}),
    };
  }

  /** Puts kept values (`read`, or the changed ones only) back into the form just rendered. */
  function apply(values) {
    for (const name of ['title', 'username', 'password', 'notes']) if (typeof values[name] === 'string') inputs[name].value = values[name];
    if (values.title) current.titleAuto = false;
    if (Array.isArray(values.urls)) {
      inputs.urls.replaceChildren(...values.urls.map((u) => urlRow(String(u?.url ?? ''), RULES.includes(u?.rule) ? u.rule : 'subdomains')));
      if (!inputs.urls.firstElementChild) inputs.urls.append(urlRow());
      inputs.showDetails();
    }
    if (inputs.vault && values.vault && current.targets.some((v) => v.id === values.vault)) inputs.vault.value = values.vault;
    if (values.totp?.kind === 'new' || values.totp?.kind === 'removed') {
      current.totp = values.totp;
      renderTotp();
    }
    if (values.secret) {
      showAdd();
      inputs.totpBox.querySelector('#ed-totp-secret').value = values.secret;
    }
    for (const name of ['password', 'notes']) inputs[name].dispatchEvent(new Event('input', { bubbles: true }));
    (values.password || !inputs.password.value ? inputs.password : inputs.username).focus();
  }

  /** `totp.kind`: 'none' | 'saved' (on the login, unchanged) | 'new' (scanned / pasted, saved on Save) | 'removed'. */
  function renderTotp() {
    const box = inputs.totpBox;
    clearInterval(timer);
    timer = 0;
    const totp = current.totp;
    const label = box.previousElementSibling;
    if (label?.classList.contains('ed-label')) label.hidden = !(totp.kind === 'saved' || totp.kind === 'new');
    if (totp.kind === 'saved' || totp.kind === 'new') {
      const info = totp.info || {};
      const name = [info.issuer, info.account].filter(Boolean).join(' · ');
      const codeEl = el('span', { class: 'ed-code' }, info.code ? formatCode(info.code) : '••• •••');
      const period = Number(info.period) || 30;
      const R = 5.5;
      const CIRC = 2 * Math.PI * R;
      const NS = 'http://www.w3.org/2000/svg';
      const ring = document.createElementNS(NS, 'svg');
      for (const [k, v] of Object.entries({ class: 'ring ed-ring', viewBox: '0 0 14 14', width: 14, height: 14 })) ring.setAttribute(k, String(v));
      const circle = (cls) => {
        const c = document.createElementNS(NS, 'circle');
        for (const [k, v] of Object.entries({ class: cls, cx: 7, cy: 7, r: R, fill: 'none', 'stroke-width': 2.2, 'stroke-linecap': 'round' })) c.setAttribute(k, String(v));
        return c;
      };
      const bar = circle('bar');
      bar.setAttribute('stroke-dasharray', CIRC.toFixed(2));
      ring.append(circle('track'), bar);
      const secs = el('span', { class: 'ed-secs', role: 'img' }, ring);
      secs.hidden = true;
      const refresh = iconButton('sync', t('editorShowCode'), () => refreshCode(), { hidden: true });
      let left = Number(info.remaining_secs) || 0;
      const tick = () => {
        if (left > 0) {
          const label = t('editorSecondsLeft', left);
          secs.title = label;
          secs.setAttribute('aria-label', label);
          secs.hidden = false;
          bar.setAttribute('stroke-dashoffset', (CIRC * (1 - left / period)).toFixed(2));
          bar.classList.toggle('low', left <= 5);
          left -= 1;
          return;
        }
        secs.hidden = true;
        codeEl.textContent = '••• •••';
        refresh.hidden = false;
        clearInterval(timer);
      };
      if (info.code) { tick(); timer = setInterval(tick, 1000); } else refresh.hidden = false;
      box.replaceChildren(el('div', { class: 'ed-totp' },
        el('div', { class: 'ed-totp-main' },
          el('div', { class: 'ed-row' }, codeEl, secs, refresh),
          el('div', { class: 'muted' }, totp.kind === 'new' ? (name ? t('editorTotpNewNamed', name) : t('editorTotpNew')) : name || t('editorTotpOn'))),
        iconButton('trash', t('editorRemoveTotp'), () => { current.totp = { kind: 'removed' }; renderTotp(); })));
      return;
    }
    const removed = totp.kind === 'removed';
    const add = textButton('plus', t('editorAddTotp'), () => showAdd(), { id: 'ed-totp-add' });
    box.replaceChildren(el('div', { class: 'ed-row' }, add,
      removed ? el('span', { class: 'ed-note' }, t('editorTotpRemoved')) : null));
  }

  /** On a tab that is no website (`can_add`): the first website typed says what the login is for. */
  function typedSite() {
    if (!state()?.can_add) return {};
    const website = [...(inputs.urls?.querySelectorAll('.ed-url-row input') || [])].map((i) => i.value.trim()).find(Boolean);
    return website ? { website } : {};
  }

  /** An error of the editor; a missing website is asked for in its field. */
  function editError(err) {
    snack(friendlyError(err, { context: 'edit' }));
    if (err?.reason === 'website_needed') inputs.urls?.querySelector('.ed-url-row input')?.focus();
  }

  const checkTotp = (totp) => (current.any
    ? send('popup.login-totp-check', { totp })
    : send('popup.totp-check', { tabId: tab().id, totp, ...typedSite() }));

  async function refreshCode() {
    const totp = current?.totp;
    if (!totp) return;
    try {
      if (totp.kind === 'new') {
        totp.info = { ...totp.info, ...(await checkTotp(totp.value)) };
      } else if (totp.kind === 'saved' && current.id) {
        const res = current.any
          ? await send('popup.login-code', { id: current.id })
          : await send('popup.totp', { tabId: tab().id, id: current.id });
        totp.info = { ...totp.info, code: res.code, remaining_secs: res.remaining_secs };
      }
      renderTotp();
    } catch (err) {
      snack(friendlyError(err, { context: 'edit' }));
    }
  }

  function showAdd() {
    const box = inputs.totpBox;
    const secret = el('input', { id: 'ed-totp-secret', type: 'text', placeholder: t('editorSecretPlaceholder'), autocomplete: 'off', spellcheck: 'false',
      'aria-label': t('editorSecretLabel') });
    const addSecret = async () => {
      const value = secret.value.trim();
      if (!value) { secret.focus(); return; }
      try {
        const info = await checkTotp(value);
        secret.value = '';
        current.totp = { kind: 'new', value, info };
        renderTotp();
      } catch (err) {
        if (err.code === 'invalid_params' && !err.reason) snack(t('editorTotpInvalid'));
        else editError(err);
      }
    };
    secret.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addSecret(); } });
    const scan = state()?.can_scan ? textButton('qr', t('editorScanQr'), () => scanQr(scan), { id: 'ed-totp-scan', class: '' }) : null;
    box.replaceChildren(el('div', { class: 'ed-totp-add' },
      scan,
      el('div', { class: 'ed-row' }, el('div', { class: 'ed-box' }, secret, iconButton('check', t('editorAdd'), addSecret, { id: 'ed-totp-ok' }),
        iconButton('close', t('commonCancel'), () => { secret.value = ''; renderTotp(); })))));
    (scan || secret).focus();
  }

  async function scanQr(button) {
    button.disabled = true;
    try {
      const res = await send('popup.totp-scan', { tabId: tab().id });
      const { totp, ...info } = res || {};
      if (!totp) throw Object.assign(new Error('No 2FA QR code found on this page.'), { code: 'not_found' });
      current.totp = { kind: 'new', value: totp, info };
      renderTotp();
    } catch (err) {
      snack(err.code === 'not_found' ? t('editorNoQr') : friendlyError(err, { context: 'edit' }));
      button.disabled = false;
    }
  }

  function urlRow(value = '', rule = 'subdomains') {
    const input = el('input', { type: 'text', class: 'ed-url', placeholder: 'example.com', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('editorWebsite') });
    input.value = value;
    const badge = el('span', { class: 'ed-badge', hidden: true });
    const gear = current.rules
      ? iconButton('gear', t('editorRuleMenu'), () => ruleMenu(row, gear), { class: 'icon-btn ed-rule', 'aria-haspopup': 'menu', 'aria-expanded': 'false' })
      : null;
    const row = el('div', { class: 'ed-box ed-url-row' }, input, badge, gear, iconButton('close', t('editorRemoveWebsite'), () => removeRow(row)));
    setRule(row, rule);
    if (current.sites) {
      const first = () => row === inputs.urls?.firstElementChild;
      row.append(siteList(input, { queryOf: siteQuery, pick: (site) => {
        input.value = `https://${site.domain}`;
        if (!first() || !current.titleAuto) return;
        clearTimeout(nameTimer);
        nameSeq++;
        inputs.title.value = site.name;
      } }));
      input.addEventListener('input', () => { if (first()) scheduleName(input.value); });
    }
    return row;
  }

  function setRule(row, rule) {
    row.dataset.rule = rule;
    const badge = row.querySelector('.ed-badge');
    badge.textContent = RULE_BADGE[rule] ? t(RULE_BADGE[rule]) : '';
    badge.hidden = !RULE_BADGE[rule];
  }

  function removeRow(row) {
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    inputs.showDetails?.();
    (next?.querySelector('input') || root.querySelector('#ed-url-add:not([hidden])') || root.querySelector('#ed-details-toggle'))?.focus();
  }

  async function ruleMenu(row, gear) {
    const opened = current;
    const url = row.querySelector('input').value.trim();
    const suggested = url ? await ruleHint(url) : null;
    if (current !== opened || !gear.isConnected) return;
    const choice = (rule, label, detail) => ({ id: `ed-rule-${rule}`, label: t(label), detail: t(detail), selected: row.dataset.rule === rule,
      tag: suggested === rule ? t('editorRuleSuggested') : undefined, onSelect: () => setRule(row, rule) });
    openMenu(gear, [
      choice('subdomains', 'editorRuleSubdomains', 'editorRuleSubdomainsDetail'),
      choice('host', 'editorRuleHost', 'editorRuleHostDetail'),
      choice('never', 'editorRuleNever', 'editorRuleNeverDetail'),
    ], { label: t('editorRuleMenu') });
  }

  function ruleHint(url) {
    if (!hints.has(url)) {
      hints.set(url, request('popup.rule-hint', { url }).then((res) => (RULES.includes(res?.suggested) ? res.suggested : null), () => null));
    }
    return hints.get(url);
  }

  async function usernameMenu(button) {
    if (button.disabled) return;
    const opened = current;
    const st = state() || {};
    let opts = null;
    if (st.can_generate_email) {
      try { opts = await request('popup.generate-options', { tabId: tab().id }); } catch { /* locked, or older: usernames only */ }
    }
    const website = { on: opts ? await mentionWebsite() : false };
    const aliases = Array.isArray(opts?.aliases) ? [...opts.aliases].sort((a, b) => Number(!!b.default) - Number(!!a.default)) : [];
    const email = [
      opts?.plus ? { id: 'ed-gen-plus', icon: 'mail', label: t('editorGenPlus'), onSelect: () => fillUsername(button, 'plus', null, website.on) } : null,
      opts?.catch_all ? { id: 'ed-gen-catchall', icon: 'mail', label: t('editorGenCatchAll'), onSelect: () => fillUsername(button, 'catch_all', null, website.on) } : null,
      ...aliases.map((a) => ({ id: `ed-gen-alias-${a.id}`, icon: 'shield', label: t('editorGenAlias', String(a.name || a.id)),
        onSelect: () => fillUsername(button, 'alias', String(a.id), website.on) })),
    ].filter(Boolean);
    if (current !== opened || !button.isConnected) return;
    const items = [st.can_generate_username
      ? { id: 'ed-gen-username', icon: 'user', label: t('editorGenRandomUsername'), onSelect: () => fillUsername(button, 'username') } : null];
    if (email.length) {
      items.push(...email, 'sep', { id: 'ed-gen-website', label: t('editorGenMentionWebsite'), checked: website.on,
        onToggle: (on) => { website.on = on; setSettings({ mentionWebsite: on }).catch(() => {}); } });
    }
    if (!items.some(Boolean)) return;
    openMenu(button, items, { label: t('editorGenerateUsername') });
  }

  async function mentionWebsite() {
    try { return (await getSettings()).mentionWebsite === true; } catch { return false; }
  }

  async function fillUsername(button, kind, service = null, website = false) {
    const opened = current;
    const input = inputs.username;
    button.disabled = true;
    button.classList.add('busy');
    button.setAttribute('aria-busy', 'true');
    if (kind === 'alias') snack(t('commonCreatingAlias'));
    try {
      let value;
      if (kind === 'username') {
        ({ username: value } = await send('popup.generate-username', {}));
      } else {
        const payload = { tabId: tab().id, kind };
        if (service) payload.service = service;
        if (website) payload.website = true;
        ({ email: value } = await send('popup.generate-email', payload));
      }
      if (current !== opened || typeof value !== 'string' || !value) return;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    } catch (err) {
      if (current === opened) snack(friendlyError(err, { context: 'generate' }));
    } finally {
      button.disabled = false;
      button.classList.remove('busy');
      button.removeAttribute('aria-busy');
    }
  }

  function scheduleCheck(now = false) {
    clearTimeout(checkTimer);
    const opened = current;
    if (!opened || !inputs.password?.value) { checkSeq++; renderCheck(null); return; }
    checkTimer = setTimeout(() => runCheck(opened), now ? 0 : CHECK_DEBOUNCE_MS);
  }

  async function runCheck(opened) {
    const seq = ++checkSeq;
    const password = inputs.password?.value;
    if (!password || current !== opened) return;
    let result = null;
    try {
      // `request`: never asks to unlock (locked, the desktop app checks the password alone).
      result = await request('popup.password-check', { tabId: tab().id, password, username: inputs.username.value.trim(),
        title: inputs.title.value.trim(), id: opened.id || undefined });
    } catch { result = null; /* an older desktop app, or none: say nothing */ }
    if (seq === checkSeq && current === opened) renderCheck(result);
  }

  function renderCheck(result) {
    const box = inputs.checkBox;
    if (!box) return;
    const list = issueTexts(result);
    if (list.length) {
      box.replaceChildren(
        el('ul', { class: 'ed-issues', 'aria-label': t('issueListLabel') },
          list.map((i) => el('li', { class: i.severity }, icon('alert', { size: 14 }), el('span', {}, i.text)))),
        ...(wantsStrongPassword(result) ? [textButton('dice', t('issueUseStrong'), () => inputs.generate?.(), { id: 'ed-use-strong' })] : []));
    } else if (looksStrong(result)) {
      box.replaceChildren(el('span', { class: 'ed-strong' }, icon('check', { size: 14 }), el('span', {}, t('issueStrong'))));
    } else {
      box.replaceChildren();
    }
  }

  /** The options (password-options.js) behind a chevron beside the field's dice button. */
  function passwordGenerator(onFill, isEmpty) {
    const opened = current;
    const options = mountPasswordOptions({
      el, prefix: 'ed-gen', site: tab()?.url || '', ask: (params) => send('popup.generate', params), alive: () => current === opened,
      onPassword: ({ password }) => onFill(password),
      refused: (err) => {
        if (err.code === 'agent_unavailable' || err.code === 'timeout') return false;
        snack(friendlyError(err));
        return true;
      },
    });
    const { panel } = options;
    panel.hidden = true;
    const toggle = el('button', { class: 'icon-btn ed-gen-toggle', type: 'button', id: 'ed-gen-toggle', title: t('genOptionsButton'),
      'aria-label': t('genOptionsButton'), 'aria-expanded': 'false', 'aria-controls': panel.id }, icon('chevronDown', { size: 16 }));
    toggle.addEventListener('click', () => (panel.hidden ? open() : hide()));
    const layer = { close: () => hide(true) };

    async function open() {
      await options.ready();
      if (current !== opened) return;
      panel.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      layers.push(layer);
      panel.querySelector('input:checked').focus({ preventScroll: true });
      panel.scrollIntoView?.({ block: 'nearest' });
      if (isEmpty()) options.make();
    }

    function hide(focusToggle = false) {
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      drop(layer);
      if (focusToggle) toggle.focus();
    }

    return { fill: () => options.make(), toggle, panel };
  }

  function siteList(input, { queryOf, pick }) {
    const opened = current;
    const listId = `${input.id || `ed-url-${++listSeq}`}-sites`;
    const list = el('ul', { class: 'ed-sites', id: listId, role: 'listbox', 'aria-label': t('editorPopularSites'), hidden: true });
    Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId })
      .forEach(([k, v]) => input.setAttribute(k, v));
    let sites = [];
    let active = -1;
    let timer = 0;
    let seq = 0;
    const layer = { close: () => hide() };

    function hide() {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      drop(layer);
    }

    function show(found) {
      sites = found;
      active = -1;
      list.replaceChildren(...sites.map((s, i) => el('li', { id: `${listId}-${i}`, class: 'ed-site', role: 'option', 'aria-selected': 'false',
        onmousedown: (e) => e.preventDefault(), onclick: () => choose(i) },
      el('span', { class: 'ed-site-letter', 'aria-hidden': 'true' }, [...s.name][0]?.toUpperCase() || '?'),
      el('span', { class: 'ed-site-name' }, s.name), el('span', { class: 'ed-site-domain' }, s.domain))));
      if (!sites.length) { hide(); return; }
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      if (!layers.includes(layer)) layers.push(layer);
    }

    function move(by) {
      active = (active + by + sites.length) % sites.length;
      list.querySelectorAll('[role="option"]').forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
      input.setAttribute('aria-activedescendant', `${listId}-${active}`);
      list.children[active]?.scrollIntoView?.({ block: 'nearest' });
    }

    function choose(i) {
      const site = sites[i];
      hide();
      if (site) pick(site);
    }

    async function ask() {
      const mine = ++seq;
      const query = queryOf(input.value);
      const found = query ? await popularSites(query) : [];
      if (current === opened && mine === seq && root.contains(input) && root.ownerDocument.activeElement === input) show(found);
    }

    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(ask, SITE_DEBOUNCE_MS); });
    input.addEventListener('blur', () => { clearTimeout(timer); seq++; hide(); });
    input.addEventListener('keydown', (e) => {
      if (list.hidden) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(active); }
      else if (e.key === 'Escape') { e.preventDefault(); hide(); }
      else if (e.key === 'Tab') hide();
    });
    return list;
  }

  async function popularSites(query) {
    try {
      const res = await request('popup.site-suggest', { query });
      return (Array.isArray(res?.sites) ? res.sites : [])
        .filter((s) => typeof s?.name === 'string' && s.name && typeof s.domain === 'string' && s.domain);
    } catch {
      return [];
    }
  }

  async function siteName(url) {
    try {
      const res = await request('popup.site-name', { url });
      return typeof res?.name === 'string' && res.name ? res.name : null;
    } catch {
      return null;
    }
  }

  /** A Name the user typed stays; an empty one, or one filled this way, follows the first website. */
  async function nameFromWebsite(url) {
    const opened = current;
    const mine = ++nameSeq;
    const host = siteQuery(url);
    if (!host || !current.titleAuto) return;
    const name = (await siteName(url)) || (/\.[a-z]{2,}$/.test(host) ? host : null);
    if (name && current === opened && mine === nameSeq && current.titleAuto) inputs.title.value = name;
  }

  function scheduleName(url) {
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => nameFromWebsite(url), SITE_DEBOUNCE_MS);
  }

  function render(data) {
    const isNew = !data.id;
    setHeading(isNew ? t('editorAddLogin') : t('editorEditLogin'));
    const title = el('input', { id: 'ed-title', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 256 });
    const username = el('input', { id: 'ed-username', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 512 });
    const password = el('input', { id: 'ed-password', type: 'password', autocomplete: 'new-password', spellcheck: 'false', maxlength: 4096 });
    const notes = el('textarea', { id: 'ed-notes', rows: 3, spellcheck: 'false', maxlength: 20000 });
    title.value = data.title || '';
    username.value = data.username || '';
    password.value = data.password || '';
    notes.value = data.notes || '';
    const reveal = iconButton('eye', t('commonShowPassword'), () => togglePassword(), { id: 'ed-reveal' });
    const togglePassword = (show = password.type === 'password') => {
      password.type = show ? 'text' : 'password';
      reveal.replaceChildren(icon(show ? 'eyeOff' : 'eye'));
      reveal.title = show ? t('commonHidePassword') : t('commonShowPassword');
      reveal.setAttribute('aria-label', reveal.title);
    };
    const generator = passwordGenerator((value) => {
      password.value = value;
      reveal.hidden = false;
      togglePassword(true);
      scheduleCheck(true);
    }, () => !password.value);
    const fillGenerated = generator.fill;
    const gen = iconButton('dice', t('editorGenerate'), fillGenerated, { id: 'ed-generate' });
    const st = state() || {};
    const userGen = st.can_generate_username || st.can_generate_email
      ? iconButton('dice', t('editorGenerateUsername'), () => usernameMenu(userGen), { id: 'ed-username-generate', 'aria-haspopup': 'menu', 'aria-expanded': 'false' })
      : null;
    const urls = el('div', { class: 'ed-urls', id: 'ed-urls' }, (data.urls || []).map((u) => urlRow(u, ruleOf(data.url_rules, u))));
    const vault = current.targets.length > 1
      ? el('select', { id: 'ed-vault' }, current.targets.map((v) => el('option', { value: v.id }, vaultName(v))))
      : null;
    if (vault) vault.value = current.vault;
    const totpBox = el('div', { id: 'ed-totp' });
    const checkBox = el('div', { class: 'ed-check', id: 'ed-check', 'aria-live': 'polite' });
    Object.assign(inputs, { title, username, password, notes, urls, totpBox, checkBox, vault, generate: fillGenerated });
    password.addEventListener('input', () => scheduleCheck());
    for (const input of [username, title]) input.addEventListener('input', () => { if (password.value) scheduleCheck(); });
    const passwordField = field(t('commonPassword'), password, reveal, gen, generator.toggle);
    passwordField.append(generator.panel);
    const eyeState = () => { reveal.hidden = !password.value; };
    password.addEventListener('input', eyeState);
    eyeState();
    passwordField.append(checkBox);

    const save = el('button', { class: 'btn primary', type: 'button', id: 'ed-save', onclick: () => submit(save) }, t('commonSave'));
    inputs.message = formMessage('ed-msg');
    const footer = el('div', { class: 'ed-actions' },
      el('button', { class: 'btn', type: 'button', id: 'ed-cancel', onclick: () => leave() }, t('commonCancel')),
      save);
    if (!isNew && tools) {
      const more = el('button', { class: 'icon-btn', type: 'button', id: 'ed-more', title: t('commonMore'), 'aria-label': t('editorMoreActions'),
        'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more', { size: 18 }));
      // The vault in this browser (`browser`): there is no Passyble app to open it in.
      more.addEventListener('click', () => openMenu(more, [
        ...(state()?.browser ? [] : [{ id: 'ed-open', icon: 'external', label: t('commonOpenInPassyble'), onSelect: () => showInPass() }, 'sep']),
        { id: 'ed-delete', icon: 'trash', label: t('editorDelete'), danger: true, onSelect: () => remove() },
      ], { label: t('editorLoginActions') }));
      tools.replaceChildren(more);
    }

    const titleField = field(t('editorTitle'), title);
    if (current.sites) {
      title.addEventListener('input', () => { current.titleAuto = !title.value.trim(); });
      titleField.querySelector('.ed-box').append(siteList(title, { queryOf: (text) => text.trim(), pick: (site) => {
        title.value = site.name;
        current.titleAuto = false;
        let first = urls.querySelector('.ed-url-row input');
        if (!first) { urls.append(urlRow()); first = urls.querySelector('.ed-url-row input'); }
        if (!first.value.trim()) first.value = `https://${site.domain}`;
      } }));
    }
    // A new login always has a website row up front (an empty one is not saved).
    if (!urls.firstElementChild) urls.append(urlRow());
    const addUrl = textButton('plus', t('editorAddWebsite'), () => { const row = urlRow(); urls.append(row); row.querySelector('input').focus(); }, { id: 'ed-url-add' });
    const details = el('div', { class: 'ed-details', id: 'ed-details' }, addUrl, vault ? field(t('editorVault'), vault) : null);
    const toggle = el('button', { class: 'ed-details-toggle', type: 'button', id: 'ed-details-toggle', 'aria-controls': 'ed-details' },
      el('span', {}, t('editorMoreDetails')), icon('chevronDown', { size: 16 }));
    const urlsLabel = el('span', { class: 'ed-label' });
    let open = hasDetails(data);
    const showDetails = () => {
      urlsLabel.textContent = t(open ? 'editorWebsites' : 'editorWebsite');
      details.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.classList.toggle('open', open);
      [...urls.children].forEach((row, i) => { row.hidden = !open && i > 0; });
    };
    toggle.addEventListener('click', () => { open = !open; showDetails(); });
    inputs.showDetails = showDetails;
    showDetails();
    const notesField = field(t('editorNotes'), notes);
    notesField.append(notesCounter(notes));
    const body = el('div', { class: 'ed-body' },
      titleField,
      el('div', { class: 'ed-field' }, urlsLabel, urls),
      field(t('commonUsername'), username, userGen),
      passwordField,
      el('div', { class: 'ed-field' }, el('span', { class: 'ed-label' }, t('editorTotp')), totpBox),
      notesField,
      toggle,
      details);
    // The card scrolls inside a plain scroller; hairlines show only while content is under an edge.
    const scroller = el('div', { class: 'ed-scroll' }, body);
    const edge = () => {
      scroller.classList.toggle('under-top', scroller.scrollTop > 0);
      footer.classList.toggle('edge', scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1);
    };
    scroller.addEventListener('scroll', edge, { passive: true });
    root.replaceChildren(el('form', { class: 'ed', autocomplete: 'off', onsubmit: (e) => { e.preventDefault(); submit(save); }, oninput: () => inputs.message?.clear() },
      scroller, inputs.message.node, footer));
    globalThis.requestAnimationFrame?.(edge);
    renderTotp();
    if (password.value) scheduleCheck(true);
    // Without the tab's website the name comes first: it suggests popular sites.
    firstField = isNew ? (data.urls?.length ? username : title) : password;
  }

  function siteRows() {
    return [...inputs.urls.querySelectorAll('.ed-url-row')]
      .map((row) => ({ url: row.querySelector('input').value.trim(), rule: row.dataset.rule }))
      .filter((s) => s.url);
  }

  function collect() {
    const sites = siteRows();
    const fields = {
      title: inputs.title.value.trim(),
      username: inputs.username.value.trim(),
      password: inputs.password.value,
      notes: inputs.notes.value,
      urls: sites.map((s) => s.url),
    };
    // The same address string as in `urls` (an older agent refuses the field).
    if (current.rules) fields.url_rules = sites.filter((s) => s.rule !== 'subdomains').map(({ url, rule }) => ({ url, rule }));
    const totp = current.totp;
    if (totp.kind === 'new') fields.totp = totp.value;
    else if (totp.kind === 'removed' && current.hadTotp) fields.totp = null;
    return fields;
  }

  /**
   * What the person changed in a login that exists: a field left alone isn't sent, so it can't put back a password
   * that changed elsewhere (the app, another device) while the form was open. The websites and their rules go together.
   */
  function changed() {
    const fields = collect();
    const same = (key) => JSON.stringify(fields[key]) === JSON.stringify(current.loaded[key]);
    if (!same('urls') || !same('url_rules')) current.loaded = { ...current.loaded, urls: null, url_rules: null };
    return Object.fromEntries(Object.entries(fields).filter(([key]) => !same(key)));
  }

  /** A new login with nothing in it at all: no name, website, username, password, 2FA or notes. */
  function isEmptyLogin() {
    const { title, username, password, notes, urls, totp } = collect();
    return !title && !username && !password && !notes.trim() && !urls.length && !totp;
  }

  async function submit(button) {
    if (!current || button.disabled || answerFirst()) return;
    const opened = current;
    const isNew = !current.id;
    if (isNew && isEmptyLogin()) { inputs.message.show(t('typedFillOne'), firstField); return; }
    const target = current.targets.find((v) => v.id === inputs.vault?.value && (isNew || v.id !== current.vault)) || null;
    button.disabled = true;
    // Into a shared vault its members see the login: the user says yes first.
    if (target && !target.home && !(await confirmMove(button, inputs.title.value.trim() || t('editorLoginFallback'), vaultName(target)))) {
      button.disabled = false;
      return;
    }
    if (current !== opened) return;
    try {
      const fields = isNew ? collect() : changed();
      if (!isNew && !Object.keys(fields).length) { /* nothing to write */ }
      else if (opened.any) await send('popup.login-save', { id: opened.id, fields });
      else await send('popup.edit-save', { tabId: tab().id, id: opened.id || undefined, fields, ...(isNew && target ? { vault: target.id } : {}) });
    } catch (err) {
      editError(err);
      button.disabled = false;
      return;
    }
    if (!target || isNew) {
      snack(t('editorSaved'));
      close(true);
      return;
    }
    // The fields are saved either way; a move that didn't happen says why.
    try {
      const moved = await send('popup.edit-move', { tabId: tab().id, id: opened.id, vault: target.id });
      close(true, { moved: { id: typeof moved?.id === 'string' ? moved.id : opened.id, vault: target } });
    } catch (err) {
      snack(friendlyError(err, { context: 'edit' }));
      close(true);
    }
  }

  function confirmMove(button, title, vault) {
    const footer = button.closest('.ed-actions');
    return new Promise((resolve) => {
      const done = (yes) => { confirming = null; box.remove(); footer.hidden = false; resolve(yes); };
      confirming = done;
      const move = el('button', { class: 'btn primary', type: 'button', id: 'ed-move-ok', onclick: () => done(true) }, t('editorMove'));
      const box = el('div', { class: 'ed-confirm', role: 'alertdialog', 'aria-labelledby': 'ed-move-text' },
        el('p', { id: 'ed-move-text' }, t('editorMoveConfirm', title, vault)),
        el('div', { class: 'ed-actions' },
          el('button', { class: 'btn', type: 'button', id: 'ed-move-cancel', onclick: () => done(false) }, t('commonCancel')),
          move));
      footer.hidden = true;
      footer.after(box);
      move.focus();
    });
  }

  async function remove() {
    if (!current?.id) return;
    const { id, any } = current;
    const title = inputs.title.value || t('editorLoginFallback');
    try {
      const res = any ? await send('popup.login-delete', { id }) : await send('popup.edit-delete', { tabId: tab().id, id });
      close(true, { deleted: { id, title, vault: res?.vault?.id } });
    } catch (err) {
      snack(friendlyError(err, { context: 'edit' }));
    }
  }

  async function showInPass() {
    try {
      await send('popup.show-item', { tabId: tab().id, id: current.id });
      snack(t('commonOpenedInPassyble'));
    } catch (err) {
      snack(friendlyError(err, { context: 'edit' }));
    }
  }

  /** An open menu or list takes the keys first; Esc during "Move to a shared vault?" answers no. */
  function onKey(e) {
    // Behind the unlock form the keys are its own.
    if (!current || e.defaultPrevented || root.closest('[hidden]')) return;
    const save = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's';
    if (e.key !== 'Escape' && !save) return;
    e.preventDefault();
    if (menuIsOpen()) return;
    if (layers.length) {
      if (!save) layers.at(-1).close();
      return;
    }
    if (save) {
      const button = root.querySelector('#ed-save');
      if (button) submit(button);
    } else {
      leave();
    }
  }
  root.ownerDocument.addEventListener('keydown', onKey);

  // Never leave the form's contents behind (popup closed, navigated, or put in the back/forward cache).
  document.defaultView?.addEventListener('pagehide', clear);

  const watch = () => keeper.start({ kind: 'login', id: current.id, inVault: current.vault, siteBound: !current.any, about: current.any ? { any: true } : {}, root, read });

  const api = {
    get isOpen() { return !!current; },
    /** A new login with `values` (e.g. a password just generated) already in its form, unsaved. */
    async openWith(values) {
      if (!(await api.open(null))) return false;
      apply(values);
      return true;
    },
    async open(item) {
      clear();
      if (!item) {
        // A tab that is no website (new tab, settings) gives neither a name nor a website.
        const url = isWeb(tab().url || '') ? tab().url : '';
        // `sites`: popular sites suggest the Name and websites; `titleAuto`: the Name is still the one given here.
        // A new login goes to the home vault unless the picker (shown with several editable vaults) says otherwise.
        // The page's login is named by its whole host (accounts.google.com), like one saved from the page; a website
        // typed here instead may still be named after its popular site.
        const targets = state()?.can_move ? vaults() : [];
        const home = targets.find((v) => v.home) || targets[0];
        current = { id: null, hadTotp: false, totp: { kind: 'none' }, vault: home?.id ?? null, targets, rules: !!state()?.can_url_rules,
          sites: !!state()?.can_sites, titleAuto: true };
        render({ id: null, title: hostOf(url).replace(/^www\./, ''), urls: originOf(url) ? [originOf(url)] : [] });
        watch();
        return true;
      }
      try {
        const data = item.data ?? (item.any ? await send('popup.login-get', { id: item.id }) : await send('popup.edit-get', { tabId: tab().id, id: item.id }));
        const vault = typeof data.vault?.id === 'string' ? data.vault.id : item.vault_id;
        const targets = state()?.can_move && !data.read_only ? vaults() : [];
        current = { id: data.id || item.id, any: item.any === true, hadTotp: !!data.totp,
          totp: data.totp ? { kind: 'saved', info: data.totp.invalid ? null : data.totp } : { kind: 'none' },
          vault, targets: targets.some((v) => v.id === vault) ? targets : [], rules: !!state()?.can_url_rules };
        render({ ...data, id: current.id });
        current.loaded = collect();
        watch();
        return true;
      } catch (err) {
        if (item.failed) return item.failed(err);
        snack(friendlyError(err, { context: 'edit' }));
        return false;
      }
    },
    /** Opens the form as it was left (form-keeper.js). A login deleted meanwhile comes back as a new one. */
    async resume({ id, any, values }) {
      let gone = false;
      const failed = (err) => {
        gone = err?.code === 'not_found';
        if (!gone && err?.code !== 'cancelled') snack(friendlyError(err, { context: 'edit' }));
        return false;
      };
      if (!(await api.open(id ? { id, any, failed } : null)) && !(gone && await api.open(null))) return false;
      apply(values || {});
      keeper.restored();
      return true;
    },
    /** Opens an unsaved login from the vault's drafts: `{ draft, item }` of `popup.draft-open`. */
    async continueDraft({ draft, item }) {
      if (!(await api.open(item ? { id: draft.item_id, any: true, vault_id: draft.vault, data: item } : null))) return false;
      const { values, conflicts } = await keeper.merge(draft);
      if (!item) current.titleAuto = !values.title;
      apply(values);
      keeper.restored(draft.id);
      if (conflicts.length) {
        const label = { title: t('editorTitle'), username: t('commonUsername'), password: t('commonPassword'), notes: t('editorNotes'), urls: t('editorWebsites'), vault: t('editorVault') };
        askConflict(root.querySelector('.ed-actions'), conflicts.map((c) => label[c] || t('editorTotp')))
          .then((mine) => { if (mine && current) apply(Object.fromEntries(conflicts.map((c) => [c, draft.mine[c] ?? (c === 'urls' ? [] : '')]))); });
      }
      return true;
    },
    /** Reads the login again; what was typed is dropped (the person chose that). False: it couldn't be read. */
    async reload() {
      const { id, any, vault } = current;
      keeper.finish();
      return api.open({ id, any, vault_id: vault });
    },
    /** Once its view shows: a hidden field takes no focus. */
    focus() { firstField?.focus(); },
    close: leave,
    clear,
  };
  return api;
}
