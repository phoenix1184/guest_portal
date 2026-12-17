import assert from 'node:assert/strict';
import test from 'node:test';
import { createGodmodeCredentials } from '../dist/admin-prod-src-godmode-credentials.js';

const password = 'test-only-godmode-password-2026!';
const errorCode = /GODMODE_CREDENTIAL_CONFIGURATION_INVALID/;

test('Godmode credentials: absent or empty configuration disables verification', async () => {
  for (const env of [{}, { GUESTPORTAL_GODMODE_PASSWORD: '' }, { GUESTPORTAL_GODMODE_PASSWORD_FILE: ' ' }]) {
    const credentials = createGodmodeCredentials(env, () => { throw new Error('Unexpected file access'); });
    assert.equal(credentials.enabled, false);
    assert.equal(await credentials.verify(password), false);
    assert.equal(await credentials.verify(''), false);
  }
});

test('Godmode credentials: ENV verifies only the exact configured password without file access', async () => {
  const env = { GUESTPORTAL_GODMODE_PASSWORD: password };
  const credentials = createGodmodeCredentials(env, () => { throw new Error('Unexpected file access'); });
  assert.equal(credentials.enabled, true);
  assert.equal(await credentials.verify(password), true);
  for (const candidate of [password + 'x', 'x' + password, password.toUpperCase(), null, undefined, {}, [], 42, 'short']) {
    assert.equal(await credentials.verify(candidate), false);
  }
  assert.equal(env.GUESTPORTAL_GODMODE_PASSWORD, password);
  assert.equal(JSON.stringify(credentials), '{"enabled":true}');
  assert.equal(Object.isFrozen(credentials), true);
});

test('Godmode credentials: future secret file removes one conventional final newline only', async () => {
  for (const ending of ['', '\n', '\r\n']) {
    const calls = [];
    const credentials = createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD_FILE: '/run/secrets/godmode' }, path => {
      calls.push(path);
      return password + ending;
    });
    assert.deepEqual(calls, ['/run/secrets/godmode']);
    assert.equal(await credentials.verify(password), true);
    assert.equal(await credentials.verify(password + ' '), false);
  }
});

test('Godmode credentials: conflicting sources reject without reading a secret or exposing values', () => {
  let reads = 0;
  assert.throws(() => createGodmodeCredentials({
    GUESTPORTAL_GODMODE_PASSWORD: password,
    GUESTPORTAL_GODMODE_PASSWORD_FILE: '/run/secrets/private-path'
  }, () => { reads++; return password; }), error => {
    assert.match(error.message, errorCode);
    assert.equal(error.message.includes(password), false);
    assert.equal(error.message.includes('private-path'), false);
    return true;
  });
  assert.equal(reads, 0);
});

test('Godmode credentials: invalid direct passwords reject without disclosing input', () => {
  for (const value of ['short', ' '.repeat(16), 'x'.repeat(1025), 'x'.repeat(15) + '\n', password + '\u0000', 'é'.repeat(513)]) {
    assert.throws(() => createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD: value }), error => {
      assert.equal(error.message, 'GODMODE_CREDENTIAL_CONFIGURATION_INVALID');
      return true;
    });
  }
});

test('Godmode credentials: file errors, relative paths and malformed file contents fail closed', () => {
  assert.throws(() => createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD_FILE: 'relative/private' }, () => password), errorCode);
  assert.throws(() => createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD_FILE: '/run/secrets/private' }, () => {
    throw new Error('PRIVATE_FILE_ERROR_AND_PATH');
  }), error => error.message === 'GODMODE_CREDENTIAL_CONFIGURATION_INVALID');
  for (const value of ['', 'short', password + '\n\n', password + '\u0000']) {
    assert.throws(() => createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD_FILE: '/run/secrets/godmode' }, () => value), errorCode);
  }
});

 test('Godmode credentials: intentional surrounding spaces are not silently normalized', async () => {
  const credentials = createGodmodeCredentials({ GUESTPORTAL_GODMODE_PASSWORD: ' ' + password + ' ' });
  assert.equal(await credentials.verify(' ' + password + ' '), true);
  assert.equal(await credentials.verify(password), false);
});
