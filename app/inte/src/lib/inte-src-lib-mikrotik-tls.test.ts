import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { readMikrotikTlsConfig, mikrotikTlsWarning } from '../../../prod/src/lib/prod-src-lib-mikrotik-tls-config.js';
import { createMikrotikFetch } from '../../../prod/src/lib/prod-src-lib-mikrotik-tls-transport.js';

// Public test fixtures only. Never use this key for a real service.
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

test('MikroTik TLS: strict booleans, HTTPS default and conflicting modes', () => {
  const url = 'https://router.example.test/rest';
  assert.equal(readMikrotikTlsConfig(url, {}).ssl, true);
  assert.throws(() => readMikrotikTlsConfig('http://router.example.test/rest', {}));
  assert.equal(readMikrotikTlsConfig('http://router.example.test/rest', { MIKROTIK_SSL: 'false' }).ssl, false);
  for (const name of ['MIKROTIK_SSL', 'MIKROTIK_ALLOW_SELF_SIGNED', 'MIKROTIK_TLS_INSECURE']) {
    for (const value of ['', 'yes', '1', 'invalid']) assert.throws(() => readMikrotikTlsConfig(url, { [name]: value }));
  }
  assert.throws(() => readMikrotikTlsConfig(url, { MIKROTIK_SSL: 'false' }));
  assert.throws(() => readMikrotikTlsConfig('http://router.example.test/rest', { MIKROTIK_SSL: 'false', MIKROTIK_TLS_INSECURE: 'true' }));
  assert.throws(() => readMikrotikTlsConfig(url, { MIKROTIK_ALLOW_SELF_SIGNED: 'true' }));
  assert.throws(() => readMikrotikTlsConfig(url, { MIKROTIK_CA_FILE: '/missing.pem' }));
  assert.throws(() => readMikrotikTlsConfig(url, { MIKROTIK_TLS_INSECURE: 'true', MIKROTIK_ALLOW_SELF_SIGNED: 'true' }));
  assert.throws(() => readMikrotikTlsConfig(url, { MIKROTIK_VERIFY_TLS: 'false' }));
  assert.throws(() => readMikrotikTlsConfig('https://user:pass@router.example.test/rest', {}));
  assert.throws(() => readMikrotikTlsConfig(url + '?secret=x', {}));
  const insecure = readMikrotikTlsConfig(url, { MIKROTIK_TLS_INSECURE: 'true' });
  assert.equal(insecure.tlsInsecure, true);
  assert.match(mikrotikTlsWarning(insecure)!, /NOT verified/);
});

test('MikroTik TLS: only explicit certificate-only PEM bundles are trusted', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mikrotik-ca-test-'));
  const file = join(directory, 'ca.pem');
  const env = { MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: file };
  try {
    assert.throws(() => readMikrotikTlsConfig('https://router.example.test/rest', env));
    writeFileSync(file, cert);
    assert.equal(readMikrotikTlsConfig('https://router.example.test/rest', env).caPem, cert);
    writeFileSync(file, key + cert);
    assert.throws(() => readMikrotikTlsConfig('https://router.example.test/rest', env));
    writeFileSync(file, 'not a certificate');
    assert.throws(() => readMikrotikTlsConfig('https://router.example.test/rest', env));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('MikroTik TLS: target and redirect rejection occurs without global TLS changes', async () => {
  const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const url = 'https://router.example.test/rest';
  let calls = 0;
  const transport = createMikrotikFetch(url, readMikrotikTlsConfig(url, {}), async (_url, init) => {
    calls++;
    assert.equal(init?.redirect, 'error');
    return new Response(null, { status: 302, headers: { Location: 'https://other.example.test/' } });
  });
  await assert.rejects(transport('https://other.example.test/rest/test'));
  assert.equal(calls, 0);
  await assert.rejects(transport(url + '/test'), /redirects/);
  assert.equal(calls, 1);
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, original);
});

test('MikroTik TLS: local HTTPS rejects unknown certificates, accepts explicit trust and supports isolated insecure mode', { timeout: 15000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mikrotik-https-test-'));
  const file = join(directory, 'ca.pem');
  writeFileSync(file, cert);
  const server = createServer({ key, cert }, (request, response) => {
    if (request.url === '/rest/redirect') { response.writeHead(302, { Location: 'http://127.0.0.1/rest' }); response.end(); return; }
    if (request.url === '/rest/large') { response.end(Buffer.alloc(1048577, 65)); return; }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'https://127.0.0.1:' + address.port + '/rest';
    const strict = createMikrotikFetch(url, readMikrotikTlsConfig(url, {}));
    await assert.rejects(strict(url + '/test'));
    const trusted = createMikrotikFetch(url, readMikrotikTlsConfig(url, { MIKROTIK_ALLOW_SELF_SIGNED: 'true', MIKROTIK_CA_FILE: file }));
    assert.deepEqual(await (await trusted(url + '/test')).json(), { ok: true });
    await assert.rejects(trusted(url + '/redirect'), /redirects/);
    await assert.rejects(trusted(url + '/large'));
    const insecure = createMikrotikFetch(url, readMikrotikTlsConfig(url, { MIKROTIK_TLS_INSECURE: 'true' }));
    assert.deepEqual(await (await insecure(url + '/test')).json(), { ok: true });
    await assert.rejects(strict(url + '/test'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
