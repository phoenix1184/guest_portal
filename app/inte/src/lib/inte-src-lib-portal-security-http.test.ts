import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import ts from 'typescript';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import type { Pool } from 'pg';
import { smsRegistrationRoutes } from '../../../prod/src/routes/prod-src-routes-sms-registration.js';
import { createSmsDeviceAuthorization, SmsDeviceAuthorizationError } from '../../../prod/src/lib/prod-src-lib-sms-device-authorization.js';
import type { SmsRegistrationDeps } from '../../../prod/src/lib/prod-src-lib-sms-registration.js';

const mac = '02:00:00:00:00:21';
const ip = '192.168.10.20';
const origin = 'https://portal.test.invalid';
const privateMarker = 'PRIVATE_BACKEND_TEST_CANARY';
const readSource = (name: string) => readFileSync(new URL('../../../../' + name, import.meta.url), 'utf8');
const serverSource = readSource('prod/src/prod-src-server.ts');
const portalSource = readSource('prod/src/routes/prod-src-routes-portal-state.ts');
const serverTree = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.ES2022, true);
const javascript = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function productionStatement(prefix: string): string {
  const statements = serverTree.statements.flatMap(node =>
    ts.isTryStatement(node) && node.catchClause?.block.getText(serverTree).includes('guest_portal_startup_failed')
      ? [...node.tryBlock.statements] : [node]);
  const matches = statements.filter(node => node.getText(serverTree).startsWith(prefix));
  assert.equal(matches.length, 1, 'Production boundary changed: ' + prefix);
  return matches[0]!.getText(serverTree);
}
function installNoStore(app: FastifyInstance): void {
  new Script(javascript(productionStatement('app.addHook("onSend"'))).runInNewContext({ app });
}
function cacheProtected(reply: { headers: Record<string, unknown> }): void {
  assert.match(String(reply.headers['cache-control'] ?? ''), /no-store/);
  assert.equal(reply.headers.pragma, 'no-cache');
  assert.equal(reply.headers.expires, '0');
}
type State = { mode: string; reads: number; writes: number; connections: number; sends: number; activations: number; lookups: number; routerFails: boolean; activationFails: boolean; host: Record<string, string> | null; targets: number[][] };
const writeHeaders = () => ({ origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' });
function noEffects(s: State): void {
  for (const key of ['reads', 'writes', 'connections', 'sends', 'activations'] as const) assert.equal(s[key], 0, key);
}

// Execute the actual portal module with an allowlisted require; never load its real DB or router client.
async function withBackend(mode: string, run: (app: FastifyInstance, s: State) => Promise<void>, trustProxy: false | string[] = false, pendingRequestType: 'initial' | 'additional' = 'initial'): Promise<void> {
  const s: State = { mode, reads: 0, writes: 0, connections: 0, sends: 0, activations: 0, lookups: 0, routerFails: false, activationFails: false, host: { address: ip, 'mac-address': mac }, targets: [] };
  class RouterDouble {
    async findHotspotHost() { s.lookups++; if (s.routerFails) throw new Error(privateMarker); return s.host; }
  }
  const device = { registrationId: 11, deviceId: 22, clientMac: mac, endsAt: new Date(Date.now() + 600000), email: 'fixture@example.invalid', requestType: pendingRequestType, otpExpiresAt: new Date(Date.now() + 600000) };
  const lookup = (expected: string) => async (target: string) => { assert.equal(target, mac); s.reads++; return s.mode === expected ? device : null; };
  const forbiddenWrite = () => { s.writes++; throw new Error(privateMarker); };
  const rows = () => s.mode === 'expired' ? [{ id: 22 }]
    : s.mode === 'sms' ? [{ challengeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', phone: '+41791234567', codeLength: 6, expiresAt: new Date(Date.now() + 300000) }]
    : [];
  const modules: Record<string, unknown> = {
    '../prod-src-config.js': { config: { publicBaseUrl: origin, guestWifiSsid: 'FixtureGuest', qr: { guestNetworkCidr: '192.168.10.0/24' }, mikrotik: {}, sms: { enabled: mode === 'sms' } } },
    '../db/prod-src-db-index.js': { pool: { async query() { s.reads++; return { rows: rows() }; }, connect: forbiddenWrite } },
    '../lib/prod-src-lib-guest-access.js': {
      findActiveDeviceByMac: lookup('active'), findVerifiedDeviceByMac: lookup('verified'), findPendingDeviceByMac: lookup('pending'),
      normalizeMac: (value: unknown) => typeof value === 'string' && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(value.trim().toUpperCase()) ? value.trim().toUpperCase() : null
    },
    '../lib/prod-src-lib-sms-device-authorization.js': { createSmsDeviceAuthorization, SmsDeviceAuthorizationError },
    '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: RouterDouble },
    './prod-src-routes-activate-hotspot-access.js': { activateAndLoginHotspotAccess: async (registrationId: number, _logger: unknown, deviceId: number) => {
      s.activations++; s.targets.push([registrationId, deviceId]);
      if (s.activationFails) throw new Error(privateMarker);
      return { status: 'ok', endsAt: device.endsAt.toISOString() };
    } }
  };
  const exports: Record<string, any> = {};
  new Script(javascript(portalSource), { filename: 'production-portal-state.js' }).runInNewContext({ exports, module: { exports }, URL, Date, require: (name: string) => {
    if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected production dependency blocked: ' + name);
    return modules[name];
  } }, { timeout: 1000 });
  assert.equal(typeof exports.portalStateRoutes, 'function');
  const pool = { async query() { s.reads++; throw new Error(privateMarker); }, async connect() { s.connections++; throw new Error(privateMarker); } } as unknown as Pool;
  const deps: SmsRegistrationDeps = {
    pool, sms: { enabled: true, provider: { name: "seven", apiKey: 'fixture-only' }, sender: 'Fixture', allowedCountries: ['CH'], otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5, resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3, sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, sendMaxPerDay: 60, requestTimeoutMs: 10000, otpHmacSecret: 'fixture-key-not-for-production'.padEnd(32, 'x') },
    authorizeDevice: createSmsDeviceAuthorization({ guestNetworkCidr: '192.168.10.0/24', mikrotikClient: new RouterDouble() }),
    sender: { async send() { s.sends++; throw new Error(privateMarker); } },
    async activate() { s.activations++; throw new Error(privateMarker); },
    guestWifiSsid: 'FixtureGuest', publicBaseUrl: origin, maxDevicesPerAccess: 0, locale: 'de-CH'
  };
  const app = Fastify({ logger: false, trustProxy });
  try {
    installNoStore(app);
    await exports.portalStateRoutes(app);
    await app.register(smsRegistrationRoutes(deps));
    await run(app, s);
  } finally { await app.close(); }
}

for (const mode of ['challenge', 'phone']) {
  test('SMS verify rejects foreign target IP/MAC before DB, budgets and activation: ' + mode, async () => {
    for (const scenario of ['outside', 'different-ip', 'different-mac', 'missing-host', 'router-error']) {
      await withBackend('none', async (app, s) => {
        if (scenario === 'different-mac') s.host = { address: ip, 'mac-address': '02:00:00:00:00:99' };
        if (scenario === 'missing-host') s.host = null;
        if (scenario === 'router-error') s.routerFails = true;
        const reply = await app.inject({ method: 'POST', url: '/sms/verify', remoteAddress: scenario === 'outside' ? '203.0.113.10' : scenario === 'different-ip' ? '192.168.10.21' : ip, payload: { clientMac: mac, code: 'AB23CD', ...(mode === 'phone' ? { phone: '+41791234567' } : { challengeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }) } });
        assert.equal(reply.statusCode, scenario === 'router-error' ? 503 : 403, reply.body);
        assert.equal(reply.json().reason, scenario === 'router-error' ? 'temporarily_unavailable' : 'device_not_authorized');
        noEffects(s); cacheProtected(reply); assert.equal(reply.body.includes(privateMarker), false);
      });
    }
  });
}
test('SMS verify cannot use body IPs or forwarded headers from an untrusted peer', async () => {
  await withBackend('none', async (app, s) => {
    const reply = await app.inject({ method: 'POST', url: '/sms/verify', remoteAddress: '203.0.113.10', headers: { 'x-forwarded-for': ip, 'x-real-ip': ip }, payload: { clientMac: mac, clientIp: ip, phone: '+41791234567', code: 'AB23CD' } });
    assert.equal(reply.statusCode, 403); noEffects(s); assert.equal(s.lookups, 0); cacheProtected(reply);
  }, ['127.0.0.1/32']);
});
test('SMS verification authorizes the target only; recipient phone has no network identity requirement', async () => {
  for (const phone of ['+41791234567', '+41791234568']) await withBackend('none', async (app, s) => {
    const reply = await app.inject({ method: 'POST', url: '/sms/verify', remoteAddress: ip, payload: { clientMac: mac, phone, code: 'AB23CD' } });
    // Positive authorization control stops deliberately at the first mocked DB read.
    assert.equal(reply.statusCode, 503); assert.equal(s.lookups, 1); assert.equal(s.reads, 1);
    assert.equal(s.connections + s.sends + s.activations, 0); cacheProtected(reply);
  });
});
for (const mode of ['active', 'verified', 'pending', 'expired', 'none', 'sms']) {
  test('GET portal-state remains read-only for ' + mode, async () => {
    await withBackend(mode, async (app, s) => {
      for (let count = 0; count < 2; count++) {
        const reply = await app.inject({ method: 'GET', url: '/portal-state?mac=' + encodeURIComponent(mac), remoteAddress: ip });
        assert.equal(reply.statusCode, 200, reply.body);
        assert.equal(reply.json().status, ({ active: 'verified', verified: 'activation_pending', pending: 'otp_pending', expired: 'expired', none: 'none', sms: 'sms_pending' } as Record<string, string>)[mode]);
        assert.equal('connection' in reply.json(), false); cacheProtected(reply);
      }
      assert.equal(s.activations + s.writes + s.connections + s.sends, 0);
    });
  });
}
test('Pending SMS state exposes only challenge, code length, expiry and a masked phone', async () => {
  await withBackend('sms', async (app, s) => {
    const reply = await app.inject({ method: 'GET', url: '/portal-state?mac=' + encodeURIComponent(mac), remoteAddress: ip });
    assert.equal(reply.statusCode, 200, reply.body);
    const body = reply.json();
    assert.deepEqual(Object.keys(body).sort(), ['status', 'message', 'challengeId', 'codeLength', 'expiresAt', 'phoneHint'].sort());
    assert.equal(body.status, 'sms_pending');
    assert.equal(body.phoneHint, '+41 ••• 67');
    assert.equal(reply.body.includes('791234567'), false);
    assert.equal(s.activations + s.writes + s.connections + s.sends, 0);
    cacheProtected(reply);
  });
});
test('Pending SMS state is not reported when SMS is disabled', async () => {
  await withBackend('none', async (app) => {
    const reply = await app.inject({ method: 'GET', url: '/portal-state?mac=' + encodeURIComponent(mac), remoteAddress: ip });
    assert.equal(reply.json().status, 'none');
  });
});
test('Pending SMS state is hidden from a foreign target', async () => {
  await withBackend('sms', async (app, s) => {
    const reply = await app.inject({ method: 'GET', url: '/portal-state?mac=' + encodeURIComponent(mac), remoteAddress: '192.168.10.21' });
    assert.equal(reply.statusCode, 403); noEffects(s);
    assert.equal(reply.body.includes('cccccccc'), false);
  });
});

test('Pending portal responses hide access metadata for initial and additional devices', async () => {
  for (const requestType of ['initial', 'additional'] as const) {
    for (const method of ['GET', 'POST'] as const) {
      await withBackend('pending', async (app, s) => {
        const response = await app.inject({ method,
          url: method === 'GET' ? '/portal-state?mac=' + encodeURIComponent(mac) : '/portal-resume',
          remoteAddress: ip, headers: writeHeaders(),
          ...(method === 'POST' ? { payload: { clientMac: mac } } : {}) });
        assert.equal(response.statusCode, 200, response.body);
        const body = response.json();
        assert.equal(body.status, 'otp_pending');
        assert.deepEqual(Object.keys(body).sort(),
          ['status', 'message', 'registrationId', 'deviceId', 'email', 'otpExpiresAt'].sort());
        for (const field of ['requestType', 'accessDurationHours', 'endsAt', 'activeDeviceCount', 'remainingDeviceSlots']) {
          assert.equal(Object.hasOwn(body, field), false, method + ' must omit ' + field);
        }
        assert.equal(s.activations + s.writes + s.connections + s.sends, 0);
        cacheProtected(response);
      }, false, requestType);
    }
  }
});

test('Portal GET and POST reject a foreign target before reading its data', async () => {
  for (const method of ['GET', 'POST'] as const) await withBackend('pending', async (app, s) => {
    const reply = await app.inject({ method, url: method === 'GET' ? '/portal-state?mac=' + encodeURIComponent(mac) : '/portal-resume', remoteAddress: '192.168.10.21', headers: writeHeaders(), ...(method === 'POST' ? { payload: { clientMac: mac } } : {}) });
    assert.equal(reply.statusCode, 403); noEffects(s); cacheProtected(reply);
    assert.equal(reply.body.includes('fixture@example.invalid'), false);
  });
});
test('POST resume rejects missing, foreign and cross-site origins before router or DB access', async () => {
  for (const scenario of ['missing', 'foreign', 'null', 'cross-site']) await withBackend('verified', async (app, s) => {
    const headers: Record<string, string> = writeHeaders();
    if (scenario === 'missing') delete headers.origin;
    if (scenario === 'foreign') headers.origin = 'https://foreign.test.invalid';
    if (scenario === 'null') headers.origin = 'null';
    if (scenario === 'cross-site') headers['sec-fetch-site'] = 'cross-site';
    const reply = await app.inject({ method: 'POST', url: '/portal-resume', remoteAddress: ip, headers, payload: { clientMac: mac } });
    assert.equal(reply.statusCode, 403); noEffects(s); assert.equal(s.lookups, 0); cacheProtected(reply);
  });
});
test('POST resume rejects malformed JSON and unsupported media types without downstream effects', async () => {
  for (const contentType of ['application/json', 'application/octet-stream']) await withBackend('verified', async (app, s) => {
    const reply = await app.inject({ method: 'POST', url: '/portal-resume', remoteAddress: ip, headers: { ...writeHeaders(), 'content-type': contentType }, payload: '{' });
    assert.ok([400, 415].includes(reply.statusCode), reply.body); noEffects(s); assert.equal(s.lookups, 0); cacheProtected(reply);
  });
});
test('GET cannot invoke resume; POST activates only the server-selected target', async () => {
  for (const mode of ['active', 'verified']) await withBackend(mode, async (app, s) => {
    const denied = await app.inject({ method: 'GET', url: '/portal-resume?mac=' + encodeURIComponent(mac), remoteAddress: ip });
    assert.equal(denied.statusCode, 404); noEffects(s); cacheProtected(denied);
    const reply = await app.inject({ method: 'POST', url: '/portal-resume', remoteAddress: ip, headers: writeHeaders(), payload: { clientMac: mac, registrationId: 999, deviceId: 999 } });
    assert.equal(reply.statusCode, 200, reply.body); assert.equal(reply.json().status, 'verified');
    assert.equal(s.activations, 1); assert.deepEqual(s.targets, [[11, 22]]); assert.equal(s.sends, 0); cacheProtected(reply);
  });
});
test('Router-check and activation failures never report a successful resume', async () => {
  for (const failure of ['router', 'activation']) await withBackend('verified', async (app, s) => {
    s.routerFails = failure === 'router'; s.activationFails = failure === 'activation';
    const reply = await app.inject({ method: 'POST', url: '/portal-resume', remoteAddress: ip, headers: writeHeaders(), payload: { clientMac: mac } });
    assert.equal(reply.statusCode, failure === 'router' ? 503 : 409, reply.body);
    assert.notEqual(reply.json().status, 'verified'); assert.equal(reply.body.includes(privateMarker), false);
    assert.equal(s.activations, failure === 'router' ? 0 : 1); assert.equal(s.sends, 0); cacheProtected(reply);
  });
});

async function withStatic(run: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'portal-http-security-'));
  const app = Fastify({ logger: false });
  try {
    for (const file of ['index.html', 'app.js', 'styles.css', 'brand_logo.png', 'brand_favicon.png']) writeFileSync(join(root, file), 'PUBLIC_FIXTURE_' + file);
    for (const file of ['app.js.orig', 'index.html.rej', 'styles.css.bak', 'app.js.map', '.env', 'notes.txt']) writeFileSync(join(root, file), privateMarker);
    mkdirSync(join(root, 'private')); writeFileSync(join(root, 'private', 'secret.txt'), privateMarker);
    installNoStore(app);
    await new Script(javascript('(async () => { ' + productionStatement('await app.register(fastifyStatic,') + ' })()')).runInNewContext({ app, fastifyStatic, path: { join: () => root }, __dirname: root });
    await app.register(rateLimit, { global: false, hook: 'preHandler' });
    app.addHook('onRequest', async (request, reply) => { if (request.url === '/rejected') return reply.code(401).send({ error: 'fixture rejection' }); });
    app.get('/', async (_request, reply) => reply.sendFile('index.html'));
    app.get('/rejected', async () => ({ ok: true }));
    app.get('/failure', async () => { throw new Error('Synthetic failure'); });
    app.post('/json', async () => ({ ok: true }));
    app.post('/limited', { config: { rateLimit: { max: 1, timeWindow: '1 minute' } } }, async () => ({ ok: true }));
    await run(app);
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
}
test('Static allowlist serves only required assets, without cache validators', async () => {
  await withStatic(async app => {
    for (const url of ['/', '/index.html', '/app.js?v=fixture']) {
      const reply = await app.inject({ method: 'GET', url });
      assert.equal(reply.statusCode, 200, reply.body); cacheProtected(reply);
      assert.equal(reply.headers.etag, undefined); assert.equal(reply.headers['last-modified'], undefined);
    }
  });
});
test('Existing backups, patches, dotfiles, source maps and private files are never served by GET or HEAD', async () => {
  await withStatic(async app => {
    for (const method of ['GET', 'HEAD'] as const) for (const url of ['/app.js.orig', '/index.html.rej', '/styles.css.bak', '/app.js.map', '/.env', '/notes.txt', '/private/secret.txt', '/%61pp.js.orig', '/%2eenv', '/./app.js.orig']) {
      const reply = await app.inject({ method, url });
      assert.ok([400, 403, 404].includes(reply.statusCode), method + ' ' + url + ': ' + reply.statusCode);
      assert.equal(reply.body.includes(privateMarker), false); cacheProtected(reply);
    }
  });
});
test('Legacy CSS, logo and favicon stay blocked even when the files exist', async () => {
  await withStatic(async app => {
    for (const method of ['GET', 'HEAD'] as const) for (const url of ['/styles.css', '/styles.css?v=fixture', '/brand_logo.png', '/brand_favicon.png', '/%62rand_logo.png']) {
      const reply = await app.inject({ method, url });
      assert.equal(reply.statusCode, 404, method + ' ' + url); cacheProtected(reply);
      assert.equal(reply.body.includes('PUBLIC_FIXTURE_'), false);
    }
  });
});

test('Production onSend retains No-Store on 400, 401, 404, 429 and 500 responses', async () => {
  await withStatic(async app => {
    for (const [url, status] of [['/rejected', 401], ['/not-found', 404], ['/failure', 500]] as const) {
      const reply = await app.inject({ method: 'GET', url }); assert.equal(reply.statusCode, status); cacheProtected(reply);
    }
    const malformed = await app.inject({ method: 'POST', url: '/json', headers: { 'content-type': 'application/json' }, payload: '{' });
    assert.equal(malformed.statusCode, 400); cacheProtected(malformed);
    assert.equal((await app.inject({ method: 'POST', url: '/limited', payload: {} })).statusCode, 200);
    const limited = await app.inject({ method: 'POST', url: '/limited', payload: {} });
    assert.equal(limited.statusCode, 429); assert.ok(Number(limited.headers['retry-after']) > 0); cacheProtected(limited);
  });
});
