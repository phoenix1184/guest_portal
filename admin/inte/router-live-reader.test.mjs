import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouterLiveReader } from '../dist/admin-prod-src-router-live-reader.js';
import { readAdminMikrotikSettings } from '../dist/admin-prod-src-mikrotik-settings.js';

// Public fixtures copied from the app TLS tests. NEVER use this key for a real service.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgs5pYPeYSPeCFlNie
JTgw7w1q1e+jlDEKQDvsxw3gc26hRANCAATxQGq2P//I21Nh6BDXoOTa89M9GpkP
V1bGlL0ko8ikrcCWo9jJ83euYOtJm0bHFVzAfLm554eg1DSNJx1JV6Ks
-----END PRIVATE KEY-----
`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUD3lzjjveVo3BNFUo3d5XmK0MkIwwCgYIKoZIzj0EAwIw
JTEjMCEGA1UEAwwaR3Vlc3QgUG9ydGFsIFRMUyBURVNUIE9OTFkwHhcNMjAwMTAx
MDAwMDAwWhcNNDAwMTAxMDAwMDAwWjAlMSMwIQYDVQQDDBpHdWVzdCBQb3J0YWwg
VExTIFRFU1QgT05MWTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABPFAarY//8jb
U2HoENeg5Nrz0z0amQ9XVsaUvSSjyKStwJaj2Mnzd65g60mbRscVXMB8ubnnh6DU
NI0nHUlXoqyjRDBCMBoGA1UdEQQTMBGCCWxvY2FsaG9zdIcEfwAAATAPBgNVHRMB
Af8EBTADAQH/MBMGA1UdJQQMMAoGCCsGAQUFBwMBMAoGCCqGSM49BAMCA0gAMEUC
IHHsMYTQui82tHdxVcCDl2gcDS+tB5seeZ8yyH2hS7e+AiEAuht92FZVlsmgOs8A
vJ8+C3dg92+YpcRI8Aeu5z4aFE4=
-----END CERTIFICATE-----
`;
const username = 'guest-2-24-abcdef12';
function settings(baseUrl, env = {}) {
  return readAdminMikrotikSettings({ MIKROTIK_BASE_URL: baseUrl,
    MIKROTIK_USERNAME: 'local-fixture-user', MIKROTIK_PASSWORD: 'LOCAL_FIXTURE_ONLY',
    MIKROTIK_SSL: String(baseUrl.startsWith('https:')), ...env });
}
function reader(baseUrl, changes = {}, env = {}) {
  return createRouterLiveReader({ ...settings(baseUrl, env), ...changes }, { allowLoopbackTestTransport: true });
}
async function local(t, handler, tls = false) {
  const requests = [];
  const handle = (request, response) => {
    response.on('error', () => {});
    request.on('error', () => response.destroy());
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
      if (handler) { handler(request, response); return; }
      const field = request.url === '/rest/ip/hotspot/user/print' ? 'name' : 'user';
      response.end(JSON.stringify([{ '.id': '*10', [field]: username }]));
    });
  };
  const server = tls ? httpsServer({ key, cert }, handle) : httpServer(handle);
  if (tls) server.on('tlsClientError', () => {});
  t.after(() => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { requests, baseUrl: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}/rest` };
}

test('Router live reader: construction is IO-free and exposes only an immutable snapshot capability', () => {
  const port = createRouterLiveReader(settings('https://router.example.test/rest'));
  assert.deepEqual(Object.keys(port), ['snapshot']);
  assert.equal(Object.isFrozen(port), true);
  assert.equal(port.remove, undefined);
});

test('Router live reader: inconsistent TLS modes, endpoints, deadlines and non-loopback test targets reject', () => {
  const base = settings('https://127.0.0.1:1/rest');
  for (const change of [{ ssl: false }, { ssl: 'true' }, { allowSelfSigned: 'false' },
    { tlsInsecure: 'false' }, { allowSelfSigned: true }, { caFile: '/missing.pem' },
    { caPem: cert }, { tlsInsecure: true, caFile: '/test.pem' },
    { timeoutMs: 0 }, { timeoutMs: 15001 }, { timeoutMs: NaN },
    { baseUrl: 'https://127.0.0.1:1/rest/other' }]) {
    assert.throws(() => createRouterLiveReader({ ...base, ...change }));
  }
  assert.throws(() => createRouterLiveReader(settings('https://router.example.test/rest'),
    { allowLoopbackTestTransport: true }), /ADMIN_MIKROTIK_TEST_TARGET_INVALID/);
});

test('Router live reader: local HTTP sends exactly three authenticated print requests with minimal fields', { timeout: 10000 }, async t => {
  const f = await local(t);
  const snapshot = await reader(f.baseUrl).snapshot();
  assert.deepEqual(snapshot, { users: [{ id: '*10', username, expiry: { state: 'missing', expiresAt: null } }], sessions: [{ id: '*10', username }], cookies: [{ id: '*10', username }] });
  assert.deepEqual(f.requests.map(request => request.path),
    ['user', 'active', 'cookie'].map(resource => `/rest/ip/hotspot/${resource}/print`));
  const authorization = `Basic ${Buffer.from('local-fixture-user:LOCAL_FIXTURE_ONLY').toString('base64')}`;
  assert.ok(f.requests.every(request => request.method === 'POST' && request.authorization === authorization));
  assert.deepEqual(f.requests.map(request => JSON.parse(request.body)),
    [{ '.proplist': ['.id', 'name', 'comment'] }, { '.proplist': ['.id', 'user'] }, { '.proplist': ['.id', 'user'] }]);
});

test('Router live reader: expiry markers cross local transport without raw comments or dynamic-state extras', { timeout: 15000 }, async t => {
  const at = '2026-11-04T16:55:55.608Z';
  for (const [comment, expiry] of [[undefined, { state: 'missing', expiresAt: null }], ['PRIVATE_COMMENT | gp-expiry-v1=' + at, { state: 'valid', expiresAt: at }], ['PRIVATE_COMMENT | gp-expiry-v1=invalid', { state: 'invalid', expiresAt: null }]]) {
    const f = await local(t, (request, response) => response.end(JSON.stringify([{ '.id': '*10', [request.url.includes('/user/') ? 'name' : 'user']: username, comment }])));
    const snapshot = await reader(f.baseUrl).snapshot();
    assert.deepEqual(snapshot.users, [{ id: '*10', username, expiry }]);
    assert.deepEqual(snapshot.sessions, [{ id: '*10', username }]);
    assert.deepEqual(snapshot.cookies, [{ id: '*10', username }]);
    assert.equal(JSON.stringify(snapshot).includes('PRIVATE_COMMENT'), false);
  }
});

test('Router live reader: test mode blocks network unless loopback transport is explicitly enabled', { timeout: 10000 }, async t => {
  const original = process.env.APP_ENV;
  process.env.APP_ENV = 'test';
  try {
    const f = await local(t);
    await assert.rejects(() => createRouterLiveReader(settings(f.baseUrl)).snapshot(), /blocked/);
    assert.equal(f.requests.length, 0);
    await reader(f.baseUrl).snapshot();
    assert.equal(f.requests.length, 3);
  } finally {
    if (original === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = original;
  }
});

test('Router live reader: redirects, HTTP errors and compressed responses fail without forwarding credentials', { timeout: 15000 }, async t => {
  const trap = await local(t, (_request, response) => response.end('[]'));
  for (const [status, headers] of [[302, { Location: trap.baseUrl + '/outside' }], [401, {}], [500, {}],
    [200, { 'Content-Encoding': 'gzip' }]]) {
    const f = await local(t, (_request, response) => { response.writeHead(status, headers); response.end('PRIVATE_LOCAL_RESPONSE'); });
    await assert.rejects(() => reader(f.baseUrl).snapshot(), error => {
      assert.equal(error.message.includes('PRIVATE_LOCAL_RESPONSE'), false);
      return true;
    });
    assert.equal(f.requests.length, 1);
  }
  assert.equal(trap.requests.length, 0);
});

test('Router live reader: malformed lists and incomplete snapshots never return partial success', { timeout: 15000 }, async t => {
  for (const payload of ['not-json', '{}', '[null]', JSON.stringify([{ '.id': '*10', name: username }, { '.id': '*10', name: username }])]) {
    const f = await local(t, (_request, response) => response.end(payload));
    await assert.rejects(() => reader(f.baseUrl).snapshot());
    assert.equal(f.requests.length, 1);
  }
  const partial = await local(t, (request, response) => response.end(request.url.includes('/user/')
    ? JSON.stringify([{ '.id': '*10', name: username }]) : '{}'));
  await assert.rejects(() => reader(partial.baseUrl).snapshot());
  assert.equal(partial.requests.length, 2);
});

test('Router live reader: the exact 2 MiB response boundary succeeds and larger bodies reject', { timeout: 15000 }, async t => {
  for (const size of [2097152, 2097153]) {
    const payload = '[' + ' '.repeat(size - 2) + ']';
    const f = await local(t, (_request, response) => response.end(payload));
    if (size === 2097152) {
      assert.deepEqual(await reader(f.baseUrl).snapshot(), { users: [], sessions: [], cookies: [] });
      assert.equal(f.requests.length, 3);
    } else {
      await assert.rejects(() => reader(f.baseUrl).snapshot());
      assert.equal(f.requests.length, 1);
    }
  }
});

test('Router live reader: absolute response deadline stops a continuously trickling incomplete body', { timeout: 10000 }, async t => {
  const f = await local(t, (_request, response) => {
    response.write('[');
    const timer = setInterval(() => response.write(' '), 20);
    response.once('close', () => clearInterval(timer));
  });
  await assert.rejects(() => reader(f.baseUrl, { timeoutMs: 500 }).snapshot(), /transport failed or timed out/);
  assert.equal(f.requests.length, 1);
});

test('Router live reader: real local TLS rejects unknown certificates, accepts explicit CA trust and isolates insecure mode', { timeout: 15000 }, async t => {
  const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const directory = mkdtempSync(join(tmpdir(), 'admin-router-ca-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const caFile = join(directory, 'public-test-ca.pem');
  writeFileSync(caFile, cert);
  const f = await local(t, undefined, true);
  await assert.rejects(() => reader(f.baseUrl).snapshot());
  assert.equal(f.requests.length, 0);
  const trusted = await reader(f.baseUrl, {}, { MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: caFile }).snapshot();
  assert.equal(trusted.users[0].username, username);
  const insecure = await reader(f.baseUrl, {}, { MIKROTIK_TLS_INSECURE: 'true' }).snapshot();
  assert.deepEqual(insecure, trusted);
  await assert.rejects(() => reader(f.baseUrl).snapshot());
  assert.equal(f.requests.length, 6);
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, original);
});
