// The typed kinds (SSH key, API credential, bank account, passport, driver's license, Wi-Fi network,
// software license, crypto wallet): their icons, names, fields in the detail view and the browser vault's
// editor, which also makes notes, cards and identities (EDITOR_KINDS). No DOM, so node can test it. Mirrors Core/desktop-app/ui/views/item-types-model.js.
//
// A field's `key` is where it lives: `username`, `password` or `url` (the first website) for the item's
// own fields, `<nested>.<field>` (`bank.iban`, `wifi.ssid`) for the kind's object, as pass-core's
// `item_named_fields` and the protocol's `items.get` name them. Secret fields are masked and fetched one
// at a time (`items.reveal`).
import { t } from './i18n.js';

/** In the order the type picker lists them. */
export const TYPED_KINDS = ['ssh_key', 'api_credential', 'bank_account', 'passport', 'driver_licence', 'wifi', 'software_licence', 'crypto_wallet'];

/** Every kind the browser vault's own editor makes and changes (logins have theirs: popup/editor.js). */
export const EDITOR_KINDS = ['note', 'card', 'identity', ...TYPED_KINDS];

export const isTypedKind = (kind) => TYPED_KINDS.includes(kind);

/** The item's object for each kind (pass-core `ItemKind::nested_key`). */
export const NESTED_KEY = {
  ssh_key: 'ssh_key', api_credential: 'api', bank_account: 'bank', passport: 'passport', driver_licence: 'driver_licence',
  wifi: 'wifi', software_licence: 'licence', crypto_wallet: 'wallet', card: 'card', identity: 'identity',
};

/** The desktop app's icons (src/shared/icons.js). */
export const KIND_ICONS = {
  ssh_key: 'terminal', api_credential: 'code', bank_account: 'landmark', passport: 'bookUser', driver_licence: 'car',
  wifi: 'wifi', software_licence: 'package', crypto_wallet: 'wallet', note: 'note', card: 'creditCard', identity: 'idCard',
};

const KIND_LABELS = {
  ssh_key: 'typedKindSshKey', api_credential: 'typedKindApiCredential', bank_account: 'typedKindBankAccount',
  passport: 'typedKindPassport', driver_licence: 'typedKindDriverLicence', wifi: 'typedKindWifi',
  software_licence: 'typedKindSoftwareLicence', crypto_wallet: 'typedKindCryptoWallet',
  note: 'popupSecureNote', card: 'cardsCard', identity: 'commonIdentity',
};

const FILTER_LABELS = {
  ssh_key: 'typedFilterSshKey', api_credential: 'typedFilterApiCredential', bank_account: 'typedFilterBankAccount',
  passport: 'typedFilterPassport', driver_licence: 'typedFilterDriverLicence', wifi: 'typedFilterWifi',
  software_licence: 'typedFilterSoftwareLicence', crypto_wallet: 'typedFilterCryptoWallet',
};

const NEW_HEADINGS = {
  ssh_key: 'typedNewSshKey', api_credential: 'typedNewApiCredential', bank_account: 'typedNewBankAccount',
  passport: 'typedNewPassport', driver_licence: 'typedNewDriverLicence', wifi: 'typedNewWifi',
  software_licence: 'typedNewSoftwareLicence', crypto_wallet: 'typedNewCryptoWallet',
  note: 'qaNewNote', card: 'typedNewCard', identity: 'typedNewIdentity',
};

const EDIT_HEADINGS = {
  ssh_key: 'typedEditSshKey', api_credential: 'typedEditApiCredential', bank_account: 'typedEditBankAccount',
  passport: 'typedEditPassport', driver_licence: 'typedEditDriverLicence', wifi: 'typedEditWifi',
  software_licence: 'typedEditSoftwareLicence', crypto_wallet: 'typedEditCryptoWallet',
  note: 'typedEditNote', card: 'typedEditCard', identity: 'typedEditIdentity',
};

const TITLE_HINTS = {
  ssh_key: 'typedTitleHintSshKey', api_credential: 'typedTitleHintApiCredential', bank_account: 'typedTitleHintBankAccount',
  passport: 'typedTitleHintDocument', driver_licence: 'typedTitleHintDocument', wifi: 'typedTitleHintWifi',
  software_licence: 'typedTitleHintSoftwareLicence', crypto_wallet: 'typedTitleHintCryptoWallet',
  note: 'typedTitleHintNote', card: 'typedTitleHintCard', identity: 'typedTitleHintIdentity',
};

export const kindLabel = (kind) => (KIND_LABELS[kind] ? t(KIND_LABELS[kind]) : '');
export const filterLabel = (kind) => (FILTER_LABELS[kind] ? t(FILTER_LABELS[kind]) : '');
export const kindIcon = (kind) => KIND_ICONS[kind] || 'note';
export const editorHeading = (kind, existing) => {
  const key = (existing ? EDIT_HEADINGS : NEW_HEADINGS)[kind];
  return key ? t(key) : '';
};
export const titleHint = (kind) => (TITLE_HINTS[kind] ? t(TITLE_HINTS[kind]) : '');

/** The field (or one of several) that names an item saved without a title (the vault does the same); null: a title is needed. */
export const TITLE_FROM = {
  ssh_key: 'ssh_key.comment', bank_account: 'bank.bank_name', passport: 'passport.full_name',
  driver_licence: 'driver_licence.full_name', wifi: 'wifi.ssid', software_licence: 'licence.product',
  card: 'card.number', identity: ['identity.first_name', 'identity.middle_name', 'identity.last_name'],
};

/** `[value, message key]`, or `[value, null, text]` for a name that is the same in every language. */
const CREDENTIAL_TYPES = [['', 'typedChoose'], ['api_key', 'typedCredentialApiKey'], ['bearer', 'typedCredentialBearer'],
  ['oauth_client', 'typedCredentialOauthClient'], ['basic', 'typedCredentialBasic']];
const ACCOUNT_TYPES = [['', 'typedChoose'], ['checking', 'typedAccountChecking'], ['savings', 'typedAccountSavings'],
  ['business', 'typedAccountBusiness']];
// pass-core `WIFI_SECURITY`; "" is "not set" (a QR code then treats it as WPA with a password).
const WIFI_SECURITY = [['', 'typedChoose'], ['wpa3', null, 'WPA3'], ['wpa2', null, 'WPA2'], ['wpa', null, 'WPA'], ['wep', null, 'WEP'],
  ['none', 'typedSecurityNone']];
const WALLET_TYPES = [['', 'typedChoose'], ['hardware', 'typedWalletHardware'], ['software', 'typedWalletSoftware'],
  ['exchange', 'typedWalletExchange'], ['paper', 'typedWalletPaper']];

const MONTHS = [['0', 'typedMonth'], ...Array.from({ length: 12 }, (_, i) => [String(i + 1), null, String(i + 1).padStart(2, '0')])];

/** `extra`: `num`: a number in the item (0: not set), `digits`: the number keys on a touch keyboard, `group`: starts a group of fields, `placeholder`: a message key. */
const F = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });

const idDocument = (prefix, number) => [
  F(`${prefix}.full_name`, 'typedFullName'),
  F(`${prefix}.number`, number, 'text', { mono: true }),
  F(`${prefix}.nationality`, 'typedNationality'),
  F(`${prefix}.issuing_country`, 'typedIssuingCountry'),
  F(`${prefix}.issuing_authority`, 'typedIssuingAuthority'),
  F(`${prefix}.birth_date`, 'typedBirthDate', 'date'),
  F(`${prefix}.birth_place`, 'typedBirthPlace'),
  F(`${prefix}.sex`, 'typedSex'),
  F(`${prefix}.issued_on`, 'typedIssuedOn', 'date'),
  F(`${prefix}.expires_on`, 'typedExpiresOn', 'date'),
];

/** Each kind's fields in the editor and detail view, in order. `label` is a message key. */
const FORMS = {
  note: [],
  card: [
    F('card.cardholder_name', 'typedCardholder'),
    F('card.number', 'typedCardNumber', 'secret', { mono: true, digits: true }),
    F('card.expiry_month', 'typedExpiryMonth', 'select', { options: MONTHS, num: true }),
    F('card.expiry_year', 'typedExpiryYear', 'text', { num: true, digits: true }),
    F('card.security_code', 'typedSecurityCode', 'secret', { mono: true, digits: true }),
    F('card.pin', 'typedPin', 'secret', { mono: true, digits: true }),
  ],
  identity: [
    F('identity.honorific', 'typedHonorific', 'text', { group: 'typedGroupName', placeholder: 'typedHonorificPlaceholder' }),
    F('identity.first_name', 'typedFirstName'),
    F('identity.middle_name', 'typedMiddleName'),
    F('identity.last_name', 'typedLastName'),
    F('identity.email', 'typedEmail', 'email', { group: 'typedGroupContact' }),
    F('identity.phone', 'typedPhone', 'tel'),
    F('identity.address1', 'typedStreet', 'text', { group: 'typedGroupAddress' }),
    F('identity.address2', 'typedAddress2'),
    F('identity.address3', 'typedAddress3'),
    F('identity.city', 'typedCity'),
    F('identity.region', 'typedProvince'),
    F('identity.postal_code', 'typedPostalCode'),
    F('identity.country', 'typedCountry'),
    F('identity.company', 'typedCompany', 'text', { group: 'typedGroupOther' }),
    F('identity.birth_date', 'typedBirthDate', 'date'),
  ],
  // The public key, type and fingerprint are read from the private key when it is saved.
  ssh_key: [
    F('ssh_key.private_key', 'typedPrivateKey', 'secret_area', { mono: true, hint: 'typedPrivateKeyHint' }),
    F('ssh_key.public_key', 'typedPublicKey', 'area', { mono: true, readonly: true }),
    F('ssh_key.comment', 'typedComment'),
    F('ssh_key.agent', 'typedSshAgent', 'check'),
  ],
  api_credential: [
    F('username', 'typedKeyId', 'text', { mono: true }),
    F('password', 'typedSecret', 'secret', { mono: true }),
    F('url', 'typedEndpoint', 'url'),
    F('api.credential_type', 'typedCredentialType', 'select', { options: CREDENTIAL_TYPES }),
    F('api.valid_from', 'typedValidFrom', 'date'),
    F('api.expires', 'typedExpiresOn', 'date'),
  ],
  bank_account: [
    F('bank.bank_name', 'typedBankName'),
    F('bank.holder', 'typedAccountHolder'),
    F('bank.account_type', 'typedAccountType', 'select', { options: ACCOUNT_TYPES }),
    F('bank.account_number', 'typedAccountNumber', 'secret', { mono: true }),
    F('bank.routing_number', 'typedRoutingNumber', 'text', { mono: true }),
    F('bank.iban', 'typedIban', 'secret', { mono: true }),
    F('bank.bic', 'typedBic', 'text', { mono: true }),
    F('bank.branch', 'typedBranch'),
    F('bank.pin', 'typedPin', 'secret', { mono: true }),
  ],
  passport: idDocument('passport', 'typedPassportNumber'),
  driver_licence: [
    ...idDocument('driver_licence', 'typedLicenceNumber').slice(0, 2),
    F('driver_licence.licence_class', 'typedLicenceClass'),
    F('driver_licence.region', 'typedRegion'),
    ...idDocument('driver_licence', '').slice(2),
  ],
  wifi: [
    F('wifi.ssid', 'typedSsid'),
    F('password', 'typedPassword', 'secret', { mono: true }),
    F('wifi.security', 'typedSecurity', 'select', { options: WIFI_SECURITY }),
    F('wifi.hidden', 'typedHiddenNetwork', 'check'),
  ],
  software_licence: [
    F('licence.product', 'typedProduct'),
    F('licence.version', 'typedVersion'),
    F('licence.license_key', 'typedLicenseKey', 'secret', { mono: true }),
    F('licence.licensed_to', 'typedLicensedTo'),
    F('username', 'typedRegisteredEmail', 'email'),
    F('licence.company', 'typedCompany'),
    F('licence.order_number', 'typedOrderNumber', 'text', { mono: true }),
    F('licence.purchase_date', 'typedPurchaseDate', 'date'),
    F('licence.expires', 'typedExpiresOn', 'date'),
    F('url', 'typedDownloadPage', 'url'),
  ],
  crypto_wallet: [
    F('wallet.wallet_type', 'typedWalletType', 'select', { options: WALLET_TYPES }),
    F('wallet.network', 'typedNetwork'),
    F('wallet.address', 'typedAddress', 'text', { mono: true }),
    F('wallet.recovery_phrase', 'typedRecoveryPhrase', 'secret_area', { mono: true }),
    F('password', 'typedWalletPassword', 'secret', { mono: true }),
    F('wallet.derivation_path', 'typedDerivationPath', 'text', { mono: true }),
  ],
};

/** Fields only the detail view shows: read from the private key, and a card's expiry as one date. */
const READ_ONLY = {
  card: [F('card.expiry', 'typedCardExpires')],
  ssh_key: [F('ssh_key.key_type', 'typedKeyType'), F('ssh_key.fingerprint', 'typedFingerprint', 'text', { mono: true })],
};

/** A new item's starting values: a Wi-Fi network is WPA2 unless the user picks another. */
const DEFAULTS = { wifi: { 'wifi.security': 'wpa2' }, card: { 'card.expiry_month': '0' } };

export const typedForm = (kind) => FORMS[kind] || [];

/** Whether Passyble's SSH agent can sign with a key of `keyType` (pass-core `ssh_can_sign`). */
export const sshCanSign = (keyType) => keyType === 'ed25519' || keyType === 'ecdsa-p256';

/** The text of a select field's value: its choice's name, or the value as stored when it isn't one of them. */
export function choiceText(field, value) {
  const found = (field.options || []).find(([v]) => v === value);
  if (!found) return String(value ?? '');
  return found[1] ? t(found[1]) : found[2];
}

/** The choices of a select field, keeping a stored value that isn't one of them (shown as stored). */
export function choices(field, value) {
  const list = (field.options || []).map(([v, key, text]) => [v, key ? t(key) : text]);
  if (value && !list.some(([v]) => v === value)) list.push([value, value]);
  return list;
}

/** The value at `key` of an item from the browser vault's `typedItem` (`data` holds the kind's object). */
export function fieldValue(item, key) {
  if (!item) return '';
  if (key === 'username' || key === 'password') return String(item[key] ?? '');
  if (key === 'url') return String((item.urls || [])[0] ?? '');
  const field = key.slice(key.indexOf('.') + 1);
  const value = item.data && typeof item.data === 'object' ? item.data[field] : undefined;
  if (typeof value === 'boolean') return value;
  return value === undefined || value === null ? '' : String(value);
}

/** The editor's starting values for `item` (null: a new one) of `kind`: `{ key: value }` for its form. */
export function formValues(item, kind) {
  const out = {};
  for (const f of typedForm(kind)) {
    const value = fieldValue(item, f.key);
    out[f.key] = f.type === 'check' ? value === true : f.num && f.type !== 'select' && value === '0' ? '' : value;
    if (!item && !out[f.key] && DEFAULTS[kind]?.[f.key] !== undefined) out[f.key] = DEFAULTS[kind][f.key];
  }
  return out;
}

/**
 * What the editor saves (`typedSave`): the kind, title and notes, the item's own `username`, `password` and
 * `urls` where the form has them, and `data` with the form's fields of the kind's object only, so the vault
 * keeps the ones it doesn't show (an SSH key's fingerprint, a newer app's keys).
 */
export function typedEdit(item, kind, values, { title = '', notes = '' } = {}) {
  const nested = NESTED_KEY[kind];
  const out = { kind, title: String(title ?? '').trim(), notes: String(notes ?? ''), data: {} };
  if (item?.id) out.id = item.id;
  for (const f of typedForm(kind)) {
    if (f.readonly) continue;
    const value = values[f.key];
    if (f.key === 'username' || f.key === 'password') {
      out[f.key] = String(value ?? '');
    } else if (f.key === 'url') {
      const rest = (item?.urls || []).slice(1);
      const first = String(value ?? '').trim();
      out.urls = first ? [first, ...rest] : rest;
    } else {
      out.data[f.key.slice(nested.length + 1)] = f.type === 'check' ? !!value : f.num ? Number(value) || 0 : String(value ?? '');
    }
  }
  return out;
}

/** Whether the item can be saved without a title: a field (`TITLE_FROM`) names it. */
export function namedByField(kind, values) {
  return [TITLE_FROM[kind] ?? []].flat().some((key) => String(values[key] ?? '').trim());
}

/** The field to fill in when an item has neither a title nor anything else to be listed by; null: only a title will do. */
export const namingField = (kind) => [TITLE_FROM[kind] ?? []].flat()[0] ?? null;

/** An expiry year is empty, or has two or four digits (31, 2031). */
export const badYear = (kind, values) => kind === 'card' && !/^(?:\d{2}|2\d{3})?$/.test(String(values['card.expiry_year'] ?? '').trim());

/** The last 4 characters of a bank account number from its public line (`Demo Bank, •••• 1234`). */
export function bankLast4(detail) {
  const m = /•••• (\S{1,4})$/.exec(String(detail || ''));
  return m ? m[1] : '';
}

const MASKS = { 'card.security_code': '•••', 'card.pin': '••••', 'bank.iban': '•••• •••• •••• ••••', 'bank.pin': '••••', 'ssh_key.private_key': '••••••••••••',
  'licence.license_key': '•••••-•••••-•••••', 'wallet.recovery_phrase': '•••• •••• •••• ••••' };

/** The mask of a secret field until it is shown. */
export function maskOf(key, detail = '') {
  if (key === 'bank.account_number' || key === 'card.number') {
    const last4 = bankLast4(detail);
    return last4 ? `•••• ${last4}` : '••••••••';
  }
  return MASKS[key] || '••••••••';
}

/** The label of a field of `items.get` (`wifi.ssid`, `password`...) for an item of `kind`; null: not one of its fields. */
export function fieldLabel(kind, name) {
  const f = [...typedForm(kind), ...(READ_ONLY[kind] || [])].find((x) => x.key === name);
  return f ? t(f.label) : null;
}

/** The label of an item's websites: an API credential's endpoint, a software license's download page. */
export function urlLabel(kind) {
  if (kind === 'api_credential') return t('typedEndpoint');
  if (kind === 'software_licence') return t('typedDownloadPage');
  return null;
}

/**
 * The detail view's rows for `items.get`'s `fields` (`[{ name, value?, secret }]`) of an item of `kind`, in
 * the form's order (the SSH key's type and fingerprint after its public key), then any field this version
 * doesn't know: `{ key, label, mono, secret, value?, mask? }`. A secret has no value until shown.
 */
export function detailRows(kind, fields, detail = '') {
  const byName = new Map((Array.isArray(fields) ? fields : []).filter((f) => f && typeof f.name === 'string').map((f) => [f.name, f]));
  const rows = [];
  const used = new Set();
  const add = (f) => {
    const got = byName.get(f.key);
    if (!got) return;
    used.add(f.key);
    if (got.secret) {
      rows.push({ key: f.key, label: t(f.label), mono: !!f.mono, secret: true, mask: maskOf(f.key, detail) });
      return;
    }
    let value = String(got.value ?? '');
    if (f.type === 'check' || value === 'true' || value === 'false') {
      if (f.key === 'ssh_key.agent') {
        const keyType = String(byName.get('ssh_key.key_type')?.value ?? '');
        if (keyType && !sshCanSign(keyType)) {
          rows.push({ key: f.key, label: t(f.label), secret: false, value: t('typedSshAgentCannot') });
          return;
        }
      }
      if (value === 'true') rows.push({ key: f.key, label: t(f.label), secret: false, value: t('typedYes'), flag: true });
      return;
    }
    if (!value) return;
    if (f.type === 'select') value = choiceText(f, value);
    rows.push({ key: f.key, label: t(f.label), mono: !!f.mono, secret: false, value });
  };
  for (const f of typedForm(kind)) {
    if (f.key === 'url') continue; // the websites come as `urls`
    add(f);
    if (f.key === 'ssh_key.public_key' || f.key === 'card.number') for (const r of READ_ONLY[kind] || []) add(r);
  }
  for (const [name, f] of byName) {
    if (used.has(name)) continue;
    if (f.secret) rows.push({ key: name, label: name, mono: true, secret: true, mask: '••••••••' });
    else if (f.value) rows.push({ key: name, label: name, mono: false, secret: false, value: String(f.value) });
  }
  return rows;
}

/** A list row's second line: the item's public line, else its kind's name. */
export const subtitle = (entry) => entry?.detail || kindLabel(entry?.kind);

/** Whether an SSH key error from the vault (`ssh_key: <code>`) asks for the key's passphrase. */
export function sshErrorKey(message) {
  const code = /ssh_key: (\w+)/.exec(String(message || ''))?.[1];
  if (code === 'needs_passphrase') return 'typedSshNeedsPassphrase';
  if (code === 'wrong_passphrase') return 'typedSshWrongPassphrase';
  if (code) return 'typedSshInvalid';
  return null;
}
