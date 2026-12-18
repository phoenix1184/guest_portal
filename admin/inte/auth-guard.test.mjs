import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerAdminAuthGuard } from '../dist/admin-prod-src-auth-guard.js';

const origin = 'https://admin.example.com';
function fixture(overrides = {}, loggerOptions) {
  const values = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-authentik-username', ADMIN_PUBLIC_ORIGIN: origin, ADMIN_TRUSTED_PROXY_CIDRS: '192.168.0.0/16', ...overrides };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const app = Fastify(loggerOptions ? { logger: loggerOptions } : {});
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    registerAdminAuthGuard(app);
  } catch (error) {
    void app.close();
    throw error;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  app.route({ method: ['GET', 'POST', 'PATCH', 'DELETE'], url: '/probe', handler: async () => ({ ok: true }) });
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}

const identity = { 'x-authentik-username': 'security-test' };
const writeHeaders = { ...identity, origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
const cases = [
  ['trusted peer and identity accepted', {}, 200],
  ['untrusted peer rejected despite identity', { remoteAddress: '203.0.113.10' }, 403],
  ['forwarded peer cannot bypass socket check', { remoteAddress: '203.0.113.10', headers: { ...identity, 'x-forwarded-for': '192.168.1.2' } }, 403],
  ['IPv4-mapped trusted peer accepted', { remoteAddress: '::ffff:192.168.1.2' }, 200],
  ['missing identity rejected', { headers: {} }, 401],
  ['blank identity rejected', { headers: { 'x-authentik-username': ' ' } }, 401],
  ['overlong identity rejected', { headers: { 'x-authentik-username': 'a'.repeat(257) } }, 401],
  ['multiple identity values rejected', { headers: { 'x-authentik-username': ['alice', 'bob'] } }, 401],
  ['valid POST accepted', { method: 'POST', headers: writeHeaders, payload: '{}' }, 200],
  ['valid PATCH accepted', { method: 'PATCH', headers: writeHeaders, payload: '{}' }, 200],
  ['valid DELETE accepted', { method: 'DELETE', headers: writeHeaders, payload: '{}' }, 200],
  ['missing origin rejected', { method: 'POST', headers: identity }, 403],
  ['foreign origin rejected', { method: 'POST', headers: { ...writeHeaders, origin: 'https://attacker.invalid' }, payload: '{}' }, 403],
  ['null origin rejected', { method: 'POST', headers: { ...writeHeaders, origin: 'null' }, payload: '{}' }, 403],
  ['cross-site metadata rejected', { method: 'POST', headers: { ...writeHeaders, 'sec-fetch-site': 'cross-site' }, payload: '{}' }, 403],
  ['non-JSON write rejected', { method: 'POST', headers: { ...writeHeaders, 'content-type': 'text/plain' }, payload: '{}' }, 415],
  ['health GET remains accessible', { url: '/healthz', remoteAddress: '127.0.0.1', headers: {} }, 200]
];
for (const [name, options, expected] of cases) {
  test(name, async () => {
    const app = fixture();
    try {
      const response = await app.inject({ method: 'GET', url: '/probe', remoteAddress: '192.168.1.2', headers: identity, ...options });
      assert.equal(response.statusCode, expected, response.body);
    } finally { await app.close(); }
  });
}

for (const [name, overrides] of [
  ['missing public origin', { ADMIN_PUBLIC_ORIGIN: undefined }],
  ['HTTP public origin', { ADMIN_PUBLIC_ORIGIN: 'http://admin.example.com' }],
  ['noncanonical public origin', { ADMIN_PUBLIC_ORIGIN: origin + '/' }],
  ['missing CIDRs', { ADMIN_TRUSTED_PROXY_CIDRS: undefined }],
  ['invalid CIDR', { ADMIN_TRUSTED_PROXY_CIDRS: 'not-a-network' }],
  ['invalid CIDR prefix', { ADMIN_TRUSTED_PROXY_CIDRS: '192.168.0.0/33' }],
  ['empty CIDR list member', { ADMIN_TRUSTED_PROXY_CIDRS: '192.168.0.0/16,' }]
]) {
  test('startup rejects ' + name, () => { assert.throws(() => fixture(overrides)); });
}

test('ADMIN_AUTH_MODE=none logs a deprecation warning and still requires the local login', async () => {
  const lines = [];
  const app = fixture({ ADMIN_AUTH_MODE: "none", ADMIN_LOGIN_USER: "admin", ADMIN_LOGIN_PASSWORD: "x".repeat(24) }, { level: 'warn', stream: { write: line => lines.push(line) } });
  await app.ready();
  assert.ok(lines.some(line => /ADMIN_AUTH_MODE=none is deprecated/.test(line)));
  assert.notEqual((await app.inject({ url: '/probe' })).statusCode, 200);
  await app.close();
});
