// "Save password?" across the browser vault and the shared vaults (background/teams/multi.js mergeSaveCheck):
// which login the answer names when several have the typed password.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSaveCheck } from '../src/background/teams/multi.js';

const HOME = { id: 'home', name: 'Personal', home: true, can_edit: true };
const TEAM = { id: 'team', name: 'Team', home: false, can_edit: true };
const VIEW = { id: 'view', name: 'Read only', home: false, can_edit: false };
const refs = [HOME, TEAM, VIEW];
const login = (id, username, ref, same) => ({ id, title: `Title ${id}`, username, ref, same });
const check = (shared, { home = { action: 'save_new' }, username = 'bob@example.com', defaultVault = 'home' } = {}) =>
  mergeSaveCheck(home, shared, { refs, username, defaultVault });

test('several shared logins with the same password: the one with the typed username is named, with its own vault', () => {
  const shared = [login('a', 'alice@example.com', TEAM, true), login('b', 'bob@example.com', VIEW, true), login('c', 'carol@example.com', TEAM, true)];
  assert.deepEqual(check(shared), { action: 'none', id: 'b', title: 'Title b', vault: VIEW });
  assert.equal(check(shared, { username: ' Carol@Example.com ' }).id, 'c', 'case and spaces do not matter');
  assert.equal(check([...shared].reverse()).id, 'b', 'whatever the order');
});

test('no username typed: the first login with the password is enough', () => {
  const shared = [login('x', 'xavier', TEAM, false), login('a', 'alice', TEAM, true), login('b', 'bob', VIEW, true)];
  assert.equal(check(shared, { username: '' }).id, 'a');
});

test("the same password under other usernames only: a new login, never someone else's called saved", () => {
  const res = check([login('a', 'alice', TEAM, true), login('c', 'carol', VIEW, true)]);
  assert.equal(res.action, 'save_new');
  assert.equal(res.id, undefined);
  assert.deepEqual(res.vaults.map((v) => v.id), ['home', 'team'], 'only vaults the person can edit');
  assert.equal(res.default_vault, 'home');
});

test('another login has the password, the typed username has an old one: that one is updated, where it can be edited', () => {
  const shared = [login('a', 'alice@example.com', TEAM, true), login('v', 'bob@example.com', VIEW, false), login('b', 'bob@example.com', TEAM, false)];
  assert.deepEqual(check(shared), { action: 'update_password', id: 'b', title: 'Title b', vault: TEAM });
  assert.equal(check(shared.slice(0, 2)).action, 'save_new', 'no update offered in a vault the person can only view');
});
