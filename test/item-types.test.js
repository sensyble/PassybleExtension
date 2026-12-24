// src/shared/item-types.js: the typed kinds' icons, names, detail rows and the editor's save, against the desktop app's model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { ICONS } from '../src/shared/icons.js';
import {
  EDITOR_KINDS, KIND_ICONS, NESTED_KEY, badYear, TYPED_KINDS, bankLast4, choices, detailRows, editorHeading, fieldLabel, filterLabel, formValues, kindLabel,
  maskOf, namedByField, sshErrorKey, subtitle, titleHint, typedEdit, typedForm, urlLabel,
} from '../src/shared/item-types.js';

test('every kind has an icon from icons.js, a name, a filter, headings and a form', () => {
  assert.deepEqual(TYPED_KINDS, ['ssh_key', 'api_credential', 'bank_account', 'passport', 'driver_licence', 'wifi', 'software_licence', 'crypto_wallet']);
  for (const kind of TYPED_KINDS) {
    assert.ok(Object.hasOwn(ICONS, KIND_ICONS[kind]), `${kind}: ${KIND_ICONS[kind]}`);
    assert.ok(kindLabel(kind) && filterLabel(kind) && editorHeading(kind, false) && editorHeading(kind, true), kind);
    assert.ok(typedForm(kind).length >= 4, kind);
    assert.ok(NESTED_KEY[kind]);
  }
  assert.equal(kindLabel('wifi'), 'Wi-Fi network');
  assert.equal(editorHeading('bank_account', true), 'Edit bank account');
  assert.equal(titleHint('passport'), 'Optional: the full name if left empty');
  assert.equal(kindLabel('login'), '');
});

test('notes, cards and identities: the editor of the vault in this browser has the desktop\'s fields, numbers saved as numbers', () => {
  assert.deepEqual(EDITOR_KINDS, ['note', 'card', 'identity', ...TYPED_KINDS]);
  for (const kind of ['note', 'card', 'identity']) {
    assert.ok(Object.hasOwn(ICONS, KIND_ICONS[kind]) && kindLabel(kind) && editorHeading(kind, false) && editorHeading(kind, true) && titleHint(kind), kind);
  }
  const desktop = new URL('../../Core/desktop-app/ui/views/editor.js', import.meta.url);
  if (existsSync(desktop)) {
    const src = readFileSync(desktop, 'utf8');
    const groups = src.slice(src.indexOf('IDENTITY_GROUPS'), src.indexOf('function blank'));
    assert.deepEqual(typedForm('identity').map((f) => f.key), [...groups.matchAll(/\["(\w+)", t\("identity\./g)].map((m) => `identity.${m[1]}`));
  }
  const empty = formValues(null, 'card');
  assert.equal(empty['card.expiry_month'], '0');
  const item = { id: 'c1', data: { cardholder_name: 'Ann', number: '4111111111111111', expiry_month: 4, expiry_year: 0, security_code: '', pin: '', brand: 'visa' } };
  const values = formValues(item, 'card');
  assert.deepEqual([values['card.expiry_month'], values['card.expiry_year']], ['4', '']);
  const edit = typedEdit(item, 'card', { ...values, 'card.expiry_year': '2031' }, { title: 'Visa' });
  assert.deepEqual([edit.data.expiry_month, edit.data.expiry_year], [4, 2031]);
  assert.equal('brand' in edit.data, false, 'the vault keeps it');
  assert.equal(typedEdit(item, 'card', values).data.expiry_year, 0);
  for (const [year, bad] of [['', false], ['31', false], ['2031', false], ['203', true], ['20311', true], ['soon', true]]) {
    assert.equal(badYear('card', { 'card.expiry_year': year }), bad, year);
  }
  assert.equal(namedByField('card', { 'card.number': '4111' }), true);
  assert.equal(namedByField('identity', { 'identity.last_name': 'Demo' }), true);
  assert.equal(namedByField('note', {}), false);
  assert.deepEqual(typedEdit(null, 'note', {}, { title: ' Door ', notes: '4711' }), { kind: 'note', title: 'Door', notes: '4711', data: {} });

  const rows = detailRows('card', [{ name: 'card.expiry', value: '04/2031', secret: false }, { name: 'card.number', secret: true },
    { name: 'card.pin', secret: true }], '•••• 1111');
  assert.deepEqual(rows.map((r) => [r.label, r.value ?? r.mask]), [['Card number', '•••• 1111'], ['Expires', '04/2031'], ['PIN', '••••']]);
});

test('the icons are the desktop app\'s (item-types-model.js KIND_ICONS)', () => {
  const desktop = new URL('../../Core/desktop-app/ui/views/item-types-model.js', import.meta.url);
  if (!existsSync(desktop)) return; // extension checked out on its own
  const src = readFileSync(desktop, 'utf8');
  for (const kind of TYPED_KINDS) assert.match(src, new RegExp(`${kind}: "${KIND_ICONS[kind]}"`), kind);
});

test('detail rows: the form\'s order, secrets masked (bank account by its last 4), choices by name, flags as Yes, unknown fields kept', () => {
  const rows = detailRows('bank_account', [
    { name: 'bank.iban', secret: true }, { name: 'bank.bank_name', value: 'Demo Bank', secret: false },
    { name: 'bank.account_type', value: 'checking', secret: false }, { name: 'bank.account_number', secret: true },
    { name: 'bank.future_field', value: 'from a newer app', secret: false },
  ], 'Demo Bank, •••• 4321');
  assert.deepEqual(rows.map((r) => r.key), ['bank.bank_name', 'bank.account_type', 'bank.account_number', 'bank.iban', 'bank.future_field']);
  assert.equal(rows[1].value, 'Checking');
  assert.equal(rows[2].mask, '•••• 4321');
  assert.equal(rows[2].value, undefined, 'a secret has no value');
  assert.equal(rows[3].mask, '•••• •••• •••• ••••');

  const wifi = detailRows('wifi', [{ name: 'wifi.ssid', value: 'HomeNet', secret: false }, { name: 'wifi.hidden', value: 'false', secret: false },
    { name: 'wifi.security', value: 'wpa3', secret: false }, { name: 'password', secret: true }]);
  assert.deepEqual(wifi.map((r) => [r.label, r.value ?? r.mask]), [['Network name', 'HomeNet'], ['Password', '••••••••'], ['Security', 'WPA3']]);

  const ssh = detailRows('ssh_key', [{ name: 'ssh_key.private_key', secret: true }, { name: 'ssh_key.public_key', value: 'ssh-rsa AAA', secret: false },
    { name: 'ssh_key.key_type', value: 'rsa-4096', secret: false }, { name: 'ssh_key.agent', value: 'true', secret: false }]);
  assert.deepEqual(ssh.map((r) => r.key), ['ssh_key.private_key', 'ssh_key.public_key', 'ssh_key.key_type', 'ssh_key.agent']);
  assert.equal(ssh[3].value, "Can't be used with the SSH agent yet");
  assert.equal(detailRows('wifi', null).length, 0);
});

test('labels by kind: the item\'s own fields mean something else per kind', () => {
  assert.equal(fieldLabel('api_credential', 'username'), 'Key ID');
  assert.equal(fieldLabel('api_credential', 'password'), 'Secret');
  assert.equal(fieldLabel('software_licence', 'username'), 'Registered email');
  assert.equal(fieldLabel('crypto_wallet', 'password'), 'Wallet password');
  assert.equal(fieldLabel('ssh_key', 'ssh_key.fingerprint'), 'Fingerprint');
  assert.equal(fieldLabel('wifi', 'bank.iban'), null);
  assert.equal(urlLabel('api_credential'), 'Endpoint');
  assert.equal(urlLabel('wifi'), null);
  assert.equal(subtitle({ kind: 'passport', detail: '' }), 'Passport');
  assert.equal(subtitle({ kind: 'wifi', detail: 'HomeNet' }), 'HomeNet');
});

test('the editor: starting values, the save keeps other websites, a new Wi-Fi network is WPA2, stored choices stay', () => {
  assert.equal(formValues(null, 'wifi')['wifi.security'], 'wpa2');
  const item = { id: 'i1', kind: 'software_licence', username: 'me@example.com', password: '', urls: ['https://dl.example', 'https://other.example'],
    data: { product: 'Demo App', license_key: 'AAAA-BBBB', fingerprint_like: 'kept' } };
  const values = formValues(item, 'software_licence');
  assert.equal(values['licence.product'], 'Demo App');
  assert.equal(values.url, 'https://dl.example');
  values.url = 'https://new.example';
  const edit = typedEdit(item, 'software_licence', values, { title: ' Demo ', notes: 'n' });
  assert.equal(edit.id, 'i1');
  assert.equal(edit.title, 'Demo');
  assert.deepEqual(edit.urls, ['https://new.example', 'https://other.example']);
  assert.equal(edit.username, 'me@example.com');
  assert.equal(edit.data.license_key, 'AAAA-BBBB');
  assert.ok(!('fingerprint_like' in edit.data), 'fields the form lacks are left to the vault');
  assert.ok(!('password' in edit), 'a software license has no password field');
  const ssh = typedEdit(null, 'ssh_key', formValues(null, 'ssh_key'));
  assert.ok(!('public_key' in ssh.data), 'read from the private key by the vault');
  assert.equal(ssh.data.agent, false);
  const select = typedForm('wifi').find((f) => f.key === 'wifi.security');
  assert.deepEqual(choices(select, 'wpa4').at(-1), ['wpa4', 'wpa4']);
  assert.equal(namedByField('wifi', { 'wifi.ssid': ' Cafe ' }), true);
  assert.equal(namedByField('api_credential', {}), false);
});

test('masks, last 4 and SSH errors', () => {
  assert.equal(bankLast4('Demo Bank, •••• 1234'), '1234');
  assert.equal(bankLast4('Demo Bank'), '');
  assert.equal(maskOf('bank.account_number', 'Demo Bank'), '••••••••');
  assert.equal(sshErrorKey('ssh_key: needs_passphrase'), 'typedSshNeedsPassphrase');
  assert.equal(sshErrorKey('ssh_key: wrong_passphrase'), 'typedSshWrongPassphrase');
  assert.equal(sshErrorKey('ssh_key: unsupported_type'), 'typedSshInvalid');
  assert.equal(sshErrorKey('title'), null);
});
