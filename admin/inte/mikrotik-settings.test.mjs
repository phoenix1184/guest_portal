import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rootCertificates } from 'node:tls';
import { readAdminMikrotikSettings, adminMikrotikWarning } from '../dist/admin-prod-src-mikrotik-settings.js';
import { createGuestRevocationTransport } from '../dist/admin-prod-src-guest-revocation-mikrotik.js';

const password = 'ROUTER_TEST_ONLY_PASSWORD';
const env = (changes = {}) => ({ MIKROTIK_BASE_URL: 'https://router.invalid/rest/',
  MIKROTIK_USERNAME: 'mock-admin', MIKROTIK_PASSWORD: password, ...changes });
const invalid = error => error.message === 'ADMIN_MIKROTIK_CONFIGURATION_INVALID';
function withFile(contents, run) {
  const dir = mkdtempSync(join(tmpdir(), 'guest-admin-settings-'));
  const path = join(dir, 'ca.pem');
  try { writeFileSync(path, contents, { mode: 0o600 }); return run(path, dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

 test('MikroTik admin settings: missing or fully blank router credentials leave the feature unconfigured', () => {
  for (const value of [{}, { MIKROTIK_BASE_URL: ' ', MIKROTIK_USERNAME: '', MIKROTIK_PASSWORD: ' ' },
    { MIKROTIK_SSL: 'false' }]) assert.equal(readAdminMikrotikSettings(value), null);
});

test('MikroTik admin settings: HTTPS defaults, normalized endpoint and credential trimming match the app', () => {
  const input = Object.freeze(env({ MIKROTIK_USERNAME: ' mock-admin ', MIKROTIK_PASSWORD: ' ' + password + ' ' }));
  const settings = readAdminMikrotikSettings(input);
  assert.equal(settings.baseUrl, 'https://router.invalid/rest');
  assert.equal(settings.username, 'mock-admin');
  assert.equal(settings.password, password);
  assert.equal(settings.ssl, true);
  assert.equal(settings.allowSelfSigned, false);
  assert.equal(settings.tlsInsecure, false);
  assert.equal(settings.caFile, '');
  assert.equal(Object.hasOwn(settings, 'caPem'), false);
  assert.equal(settings.timeoutMs, 15000);
  assert.equal(adminMikrotikWarning(settings), null);
  assert.equal(input.MIKROTIK_USERNAME, ' mock-admin ');
  assert.equal(input.MIKROTIK_PASSWORD, ' ' + password + ' ');
});

test('MikroTik admin settings: explicit HTTP ENV is supported and reports its transport limitation', () => {
  const settings = readAdminMikrotikSettings(env({ MIKROTIK_BASE_URL: 'http://router.invalid/rest/',
    MIKROTIK_SSL: ' FaLsE ', MIKROTIK_VERIFY_TLS: 'false' }));
  assert.equal(settings.ssl, false);
  assert.equal(settings.baseUrl, 'http://router.invalid/rest');
  const warning = adminMikrotikWarning(settings);
  assert.match(warning, /HTTP/);
  assert.match(warning, /not transport-encrypted/);
  assert.equal(warning.includes(password), false);
  assert.equal(warning.includes(settings.username), false);
});

test('MikroTik admin settings: schemes, endpoint boundaries and strict boolean values reject mismatches', () => {
  for (const change of [
    { MIKROTIK_BASE_URL: 'http://router.invalid/rest' },
    { MIKROTIK_SSL: 'false' },
    { MIKROTIK_BASE_URL: 'ftp://router.invalid/rest' },
    { MIKROTIK_BASE_URL: 'https://user:password@router.invalid/rest' },
    { MIKROTIK_BASE_URL: 'https://router.invalid/not-rest' },
    { MIKROTIK_BASE_URL: 'https://router.invalid/rest?x=1' },
    { MIKROTIK_BASE_URL: 'https://router.invalid/rest#x' },
    { MIKROTIK_BASE_URL: 'not a URL' }
  ]) assert.throws(() => readAdminMikrotikSettings(env(change)), invalid);
  for (const key of ['MIKROTIK_SSL', 'MIKROTIK_ALLOW_SELF_SIGNED', 'MIKROTIK_TLS_INSECURE', 'MIKROTIK_VERIFY_TLS']) {
    for (const value of ['', 'yes', '0', 'invalid']) assert.throws(() => readAdminMikrotikSettings(env({ [key]: value })), invalid);
  }
  assert.equal(readAdminMikrotikSettings(env({ MIKROTIK_SSL: ' TrUe ' })).ssl, true);
});

test('MikroTik admin settings: partial and oversized credential configuration never silently disables checks', () => {
  for (const key of ['MIKROTIK_BASE_URL', 'MIKROTIK_USERNAME', 'MIKROTIK_PASSWORD']) {
    for (const value of [undefined, '', ' ']) assert.throws(() => readAdminMikrotikSettings(env({ [key]: value })), invalid);
  }
  for (const change of [{ MIKROTIK_BASE_URL: 'x'.repeat(2049) },
    { MIKROTIK_USERNAME: 'x'.repeat(257) }, { MIKROTIK_PASSWORD: 'x'.repeat(4097) }]) {
    assert.throws(() => readAdminMikrotikSettings(env(change)), invalid);
  }
});

test('MikroTik admin settings: HTTP cannot be combined with HTTPS-only trust settings', () => {
  for (const change of [{ MIKROTIK_ALLOW_SELF_SIGNED: 'true' },
    { MIKROTIK_TLS_INSECURE: 'true' }, { MIKROTIK_CA_FILE: '/not-read/ca.pem' }]) {
    assert.throws(() => readAdminMikrotikSettings(env({ MIKROTIK_BASE_URL: 'http://router.invalid/rest',
      MIKROTIK_SSL: 'false', ...change })), invalid);
  }
});

test('MikroTik admin settings: self-signed trust needs a CA file and cannot mix with insecure TLS', () => {
  for (const change of [
    { MIKROTIK_ALLOW_SELF_SIGNED: 'true' },
    { MIKROTIK_CA_FILE: '/not-read/ca.pem' },
    { MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: 'relative.pem' },
    { MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: '/not-read/ca.pem', MIKROTIK_TLS_INSECURE: 'true' }
  ]) assert.throws(() => readAdminMikrotikSettings(env(change)), invalid);
});

test('MikroTik admin settings: explicit insecure TLS and legacy verification flags must agree', () => {
  const insecure = readAdminMikrotikSettings(env({ MIKROTIK_TLS_INSECURE: 'true', MIKROTIK_VERIFY_TLS: 'false' }));
  assert.equal(insecure.tlsInsecure, true);
  assert.match(adminMikrotikWarning(insecure), /NOT verified/);
  const strict = readAdminMikrotikSettings(env({ MIKROTIK_VERIFY_TLS: 'true' }));
  assert.equal(strict.tlsInsecure, false);
  assert.equal(adminMikrotikWarning(strict), null);
  for (const change of [{ MIKROTIK_VERIFY_TLS: 'false' },
    { MIKROTIK_VERIFY_TLS: 'true', MIKROTIK_TLS_INSECURE: 'true' }]) {
    assert.throws(() => readAdminMikrotikSettings(env(change)), invalid);
  }
});

test('MikroTik admin settings: certificate-only PEM bundles load without disabling verification', () => {
  assert.ok(rootCertificates.length > 0);
  const pem = rootCertificates[0] + '\n' + rootCertificates[0] + '\n';
  withFile(pem, path => {
    const settings = readAdminMikrotikSettings(env({ MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: path }));
    assert.equal(settings.caFile, path);
    assert.equal(settings.caPem, pem);
    assert.equal(settings.ssl, true);
    assert.equal(settings.allowSelfSigned, true);
    assert.equal(settings.tlsInsecure, false);
    assert.equal(adminMikrotikWarning(settings), null);
  });
});

test('MikroTik admin settings: missing, non-file, oversized and malformed CA inputs fail closed', () => {
  const read = path => readAdminMikrotikSettings(env({ MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: path }));
  withFile('unused', (_path, dir) => {
    assert.throws(() => read(join(dir, 'missing.pem')), invalid);
    assert.throws(() => read(dir), invalid);
  });
  for (const value of ['', 'not a certificate', 'x'.repeat(262145),
    rootCertificates[0] + '\nPRIVATE KEY\n', rootCertificates[0] + '\nUnexpected data\n',
    '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----\n']) {
    withFile(value, path => assert.throws(() => read(path), invalid));
  }
});

test('MikroTik admin settings: ENV-selected SSL reaches the adapter unchanged using mock transport only', async () => {
  for (const [ssl, scheme] of [['false', 'http'], ['true', 'https']]) {
    const settings = readAdminMikrotikSettings(env({ MIKROTIK_SSL: ssl, MIKROTIK_BASE_URL: scheme + '://router.invalid/rest' }));
    const calls = [];
    const transport = createGuestRevocationTransport(settings, { allowTestTransport: true,
      fetcher: async (url, init) => { calls.push({ url, init }); return Response.json([]); } });
    assert.deepEqual(await transport.snapshot(), { users: [], sessions: [], cookies: [] });
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => call.url.startsWith(scheme + '://router.invalid/rest/')));
    assert.ok(calls.every(call => call.init.redirect === 'error'));
  }
});

test('MikroTik admin settings: configuration errors never echo credential or endpoint input', () => {
  const marker = 'PRIVATE_SETTINGS_FIXTURE';
  for (const change of [{ MIKROTIK_BASE_URL: 'https://user:' + marker + '@router.invalid/rest' },
    { MIKROTIK_USERNAME: marker.repeat(40) }, { MIKROTIK_PASSWORD: marker.repeat(300) },
    { MIKROTIK_SSL: marker }, { MIKROTIK_BASE_URL: marker }]) {
    assert.throws(() => readAdminMikrotikSettings(env(change)), error => {
      assert.equal(error.message, 'ADMIN_MIKROTIK_CONFIGURATION_INVALID');
      assert.equal(error.message.includes(marker), false);
      assert.equal(error.stack.includes(marker), false);
      assert.equal(Object.hasOwn(error, 'cause'), false);
      return true;
    });
  }
});
