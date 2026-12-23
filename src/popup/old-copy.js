// A shared vault of which only an older copy was offered (browser mode, `teams.old-copy`): what is known about the
// copy, opening it to read only, and, for a manager, a decision about every member before a new key is made. Worded as
// in the desktop app. What can't be known is said as not known, and nothing is chosen for the user.
import { t, tp } from '../shared/i18n.js';
import { icon } from '../shared/svg-icon.js';
import { friendlyError } from '../shared/messages.js';
import { savedAt } from '../shared/broken-vault.js';
import { teamsErrorKey } from '../shared/vaults.js';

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

const ROLES = { manage: 'teamsRoleManage', edit: 'teamsRoleEdit', view: 'teamsRoleView', fill: 'teamsRoleFill' };
const roleText = (role) => (ROLES[role] ? t(ROLES[role]) : '');

function changeText({ op, person, role, group }) {
  switch (op) {
    case 'add': return t('teamsChangeAdd', person, roleText(role));
    case 'set_role': return t('teamsChangeRole', person, roleText(role));
    case 'set_group': return group ? t('teamsChangeGroup', person, group) : t('teamsChangeGroupNone', person);
    case 'replace_keys': return t('teamsChangeKeys', person);
    case 'remove': return t('teamsChangeRemove', person);
    default: return '';
  }
}

/** A new key can be made: by a manager (or somebody nobody can tell that of), with a fingerprint where one is needed. */
const canMake = (copy) => ['yes', 'unknown'].includes(copy.can_confirm) && (!copy.compare || !!copy.signer_fingerprint);

export function mountOldCopy({ heading, body, call, showView, onClose, onChanged, snack }) {
  let copy = null;
  let step = '';
  let busy = false;
  let seq = 0;

  function clear() {
    seq++;
    copy = null;
    step = '';
    busy = false;
    heading.textContent = '';
    body.replaceChildren();
  }

  function close() {
    clear();
    onClose();
  }

  /** From the members back to the facts, from there to the list. */
  function back() {
    if (busy) return;
    if (step === 'members') renderFacts();
    else close();
  }

  async function open(vault) {
    const mine = ++seq;
    let res;
    try {
      res = await call('teams.old-copy', { vault });
    } catch (err) {
      if (mine !== seq || err?.code === 'cancelled') return;
      snack(friendlyError(err));
      onChanged();
      return;
    }
    if (mine !== seq) return;
    copy = res;
    renderFacts();
    showView();
    body.scrollTop = 0;
    // From the top: the button at the end would scroll the warnings away.
    body.focus({ preventScroll: true });
  }

  const banner = (text) => el('div', { class: 'quarantine-banner', role: 'alert' },
    el('span', { class: 'quarantine-icon' }, icon('shieldAlert', { size: 18 })), el('div', { class: 'quarantine-text' }, el('p', {}, text)));
  const note = (text) => el('p', {}, text);

  const signedBy = () => (copy.signer_fingerprint
    ? el('div', {}, el('p', { class: 'muted' }, t('teamsOldCopySignedBy', copy.signed_by)), el('code', { class: 'fingerprint' }, copy.signer_fingerprint))
    : banner(t('teamsNoFingerprint')));

  /** Everybody in the copy's list; `control(member)`: what is decided about each of the others. */
  function memberList(control = () => null) {
    const rows = copy.members.map((m) => {
      const waiting = m.waiting && !m.unusable_key;
      return el('li', {}, el('span', { class: 'title' }, m.name, m.you ? el('span', { class: 'tag' }, t('teamsYou')) : null,
        m.unusable_key ? el('span', { class: 'tag danger' }, t('teamsMemberUnusable')) : null, waiting ? el('span', { class: 'tag' }, t('teamsMemberWaiting')) : null),
      el('span', { class: 'sub' }, roleText(m.shown_role || m.role)),
      m.pin === 'changed' ? el('span', { class: 'sub oc-error' }, t('teamsKeysChangedWarning', m.name)) : null,
      m.unusable_key ? el('span', { class: 'sub' }, t('teamsMemberUnusableSub', m.name)) : null, m.you ? null : control(m));
    });
    return el('ul', { class: 'oc-members', 'aria-label': t('teamsWhoHasAccess') }, ...rows);
  }

  function renderFacts() {
    step = 'facts';
    heading.textContent = t('teamsOldCopyOpenTitle', copy.name);
    const written = savedAt(copy.written_at);
    const make = canMake(copy)
      ? [note(t('teamsOldCopyMakeSub')), el('div', { class: 'ed-actions' },
        el('button', { class: 'btn', type: 'button', id: 'oc-make', onclick: () => { if (!busy) renderMembers(); } }, icon('key'), t('teamsNewKeyMake')))]
      : [];
    body.replaceChildren(note(t('teamsOldCopyText')),
      ...(copy.signer_status === 'changed' ? [banner(t('teamsKeysChangedWarning', copy.signed_by))] : []),
      ...(copy.accepted_before ? [] : [banner(t('teamsOldCopyNotAccepted', copy.signed_by))]),
      ...(copy.items_may_be_changed ? [banner(t('teamsOldCopyKeyReplaced'))] : []),
      el('p', { class: 'muted' }, copy.lists_behind > 0 ? tp('teamsOldCopyBehind', copy.lists_behind) : t('teamsOldCopyBehindUnknown')),
      ...(written ? [el('p', { class: 'muted' }, t('teamsOldCopyWritten', written))] : []),
      signedBy(), memberList(), note(t('teamsOldCopyOpenSub')),
      el('div', { class: 'ed-actions' }, el('button', { class: 'btn primary', type: 'button', id: 'oc-open', onclick: read }, t('teamsOldCopyOpen'))),
      ...make);
    body.scrollTop = 0;
  }

  async function read() {
    if (busy || !copy) return;
    busy = true;
    const { vault, name, confirm } = copy;
    try {
      await call('teams.old-copy-open', { vault, confirm });
    } catch (err) {
      failed(err);
      return;
    }
    snack(t('teamsOldCopyOpened', name));
    close();
    onChanged();
  }

  /** The copy changed since it was shown: nothing was done, and it has to be looked at again. */
  function failed(err, error = null) {
    busy = false;
    if (err?.code === 'cancelled') return;
    const again = ['old_copy_changed', 'old_copy_not_needed'].includes(err?.code);
    // Why nobody was added or removed stays on the page.
    if (error?.isConnected && !again) { error.textContent = friendlyError(err); return; }
    snack(friendlyError(err));
    if (!again) return;
    close();
    onChanged();
  }

  function renderMembers() {
    step = 'members';
    heading.textContent = t('teamsNewKeyTitle', copy.name);
    const chosen = new Map();
    const check = (id, text) => el('label', { class: 'ti-check' }, el('input', { type: 'checkbox', id }), text);
    const list = memberList((m) => el('div', { class: 'ed-box' }, el('select', { 'aria-label': t('teamsOldCopyAccessOf', m.name), 'data-account': m.account,
      onchange: (e) => { chosen.set(m.account, e.target.value); } },
    el('option', { value: '' }, t('teamsOldCopyChoose')), el('option', { value: 'keep' }, t('teamsOldCopyKeep')),
    el('option', { value: 'remove' }, t('teamsOldCopyRemove')))));
    const error = el('p', { class: 'oc-error', id: 'oc-error', role: 'alert' });
    const go = el('button', { class: 'btn primary', type: 'button', id: 'oc-confirm', onclick: () => make(chosen, error) }, t('teamsNewKeyMake'));
    body.replaceChildren(note(t('teamsOldCopyMembers')),
      ...(copy.can_confirm === 'unknown' ? [banner(t('teamsOldCopyManagerUnknown'))] : []),
      ...(copy.items_may_be_changed ? [banner(t('teamsOldCopyKeyReplaced'))] : []),
      list, ...copy.changes.map(changeText).filter(Boolean).map((x) => el('p', { class: 'muted' }, t('teamsOldCopyChange', x))),
      ...(copy.compare ? [signedBy(), check('oc-compared', t('teamsCompared'))] : []),
      ...(copy.items_may_be_changed ? [check('oc-items', t('teamsOldCopyItemsAgree'))] : []),
      error, el('div', { class: 'ed-actions' }, el('button', { class: 'btn', type: 'button', onclick: back }, t('commonCancel')), go));
    body.scrollTop = 0;
  }

  async function make(chosen, error) {
    if (busy || !copy) return;
    const others = copy.members.filter((m) => !m.you);
    const compared = body.querySelector('#oc-compared')?.checked === true;
    const itemsMayBeChanged = body.querySelector('#oc-items')?.checked === true;
    error.textContent = !others.every((m) => ['keep', 'remove'].includes(chosen.get(m.account))) ? t('teamsOldCopyUndecided')
      : copy.compare && !compared ? t('teamsOldCopyCompareFirst', copy.signed_by)
        : copy.items_may_be_changed && !itemsMayBeChanged ? t('teamsOldCopyItemsFirst') : '';
    if (error.textContent) return;
    busy = true;
    const { vault, name, confirm } = copy;
    let res;
    try {
      res = await call('teams.old-copy-confirm', { vault, confirm, compared, itemsMayBeChanged,
        remove: others.filter((m) => chosen.get(m.account) === 'remove').map((m) => m.account) });
    } catch (err) {
      failed(err, error);
      return;
    }
    // Made here, but the others don't have it yet: said as what it is, never as done.
    snack(res?.uploaded === true ? t('teamsNewKeyDone', name) : t('syncFailed', name, t(teamsErrorKey(res?.code))));
    close();
    onChanged();
  }

  return {
    open,
    close,
    back,
    clear,
    get isOpen() { return copy !== null; },
  };
}
