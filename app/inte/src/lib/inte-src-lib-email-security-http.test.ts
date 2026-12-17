import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import * as crypto from 'node:crypto';
import ts from 'typescript';
import Fastify from 'fastify';
import * as authorization from '../../../prod/src/lib/prod-src-lib-sms-device-authorization.js';
import * as emailOtpCrypto from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';

const mac = ['02', '00', '00', '00', '00', '21'].join(':');
const ip = '192.168.10.21';
const marker = 'PRIVATE_EMAIL_TEST_ERROR';
const token = 'A'.repeat(43);
const config = { qr: { guestNetworkCidr: '192.168.10.0/24' }, mikrotik: {},
  otp: { length: 6, ttlMinutes: 10 }, security: { hotspotCredentialEncryptionKey: 'a'.repeat(64) },
  guestWifiSsid: 'TestGuest', publicBaseUrl: 'https://portal.test.invalid',
  verifyPublicBaseUrl: 'https://verify.test.invalid' };
const access = {
  normalizeEmail: (v: unknown) => typeof v === 'string' ? v.trim().toLowerCase() || null : null,
  normalizeMac: (v: unknown) => typeof v === 'string' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(v.trim()) ? v.trim().toUpperCase() : null,
  getClientIp: (r: { ip: string }) => r.ip.trim() || null
};
function load(file: string, overrides: Record<string, unknown>) {
  const source = readFileSync(new URL('../../../../prod/src/routes/' + file, import.meta.url), 'utf8');
  const modules: Record<string, unknown> = {
    '../lib/prod-src-lib-email-otp-crypto.js': emailOtpCrypto,
    'node:crypto': crypto, '../prod-src-config.js': { config },
    '../lib/prod-src-lib-guest-access.js': access,
    '../lib/prod-src-lib-credential-crypto.js': { sha256: (v: string) => crypto.createHash('sha256').update(v).digest('hex') },
    ...overrides
  };
  const exports: Record<string, any> = {};
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  new Script(js).runInNewContext({ exports, module: { exports }, URL, Date, Error, Buffer, require(name: string) {
    if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected dependency: ' + name); return modules[name];
  } }, { timeout: 1000 });
  return exports;
}
async function registration(options: { source?: string; headers?: Record<string, string>; host?: unknown; routerError?: boolean; blockedBudget?: boolean; trustProxy?: false | string[]; body?: Record<string, unknown> } = {}) {
  const calls = { router: 0, budget: 0, db: 0, mail: 0 };
  const stop = () => { calls.db++; throw new Error(marker); };
  const routes = load('prod-src-routes-register.ts', {
    '../lib/prod-src-lib-sms-device-authorization.js': authorization,
    '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: class { async findHotspotHost() {
      calls.router++; if (options.routerError) throw new Error(marker);
      return options.host === undefined ? { address: ip, 'mac-address': mac } : options.host;
    } } },
    '../db/prod-src-db-index.js': { withTransaction: stop, pool: {},
      sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.reduce((text, part, index) => text + '$' + index + part), values }) },
    '../lib/prod-src-lib-otp-security-budget.js': { sendBudgets: () => [], async reserveOtpBudgets() {
      calls.budget++; if (options.blockedBudget) return { allowed: false, retryAfter: 60 }; throw new Error(marker);
    } },
    '../lib/prod-src-lib-mail.js': { async sendOtpEmail() { calls.mail++; throw new Error(marker); } }
  });
  const app = Fastify({ logger: false, trustProxy: options.trustProxy ?? false });
  try {
    await routes.registerRoutes(app);
    const response = await app.inject({ method: 'POST', url: '/register', remoteAddress: options.source ?? ip,
      headers: options.headers, payload: options.body ?? { email: 'recipient@example.invalid', clientMac: mac } });
    assert.equal(response.body.includes(marker), false);
    return { response, calls };
  } finally { await app.close(); }
}
test('Email HTTP: invalid formats, excessive lengths and ASCII controls stop all side effects', async () => {
  const email = 'recipient@example.invalid';
  const invalid: Record<string, unknown>[] = [
    ...['missing-at', 'a@@example.invalid', 'a b@example.invalid', 'a@example', 'a@', '@example.invalid', 'a'.repeat(255) + '@example.invalid'].map(email => ({ email, clientMac: mac })),
    { email, clientMac: mac, phone: '1'.repeat(65) }, { email, clientMac: mac, fullName: 'N'.repeat(201) }
  ];
  for (const field of ['email', 'phone', 'fullName', 'clientMac']) {
    for (const char of Array.from({ length: 33 }, (_, i) => String.fromCharCode(i === 32 ? 127 : i))) {
      invalid.push({ email, clientMac: mac, [field]: char + (field === 'email' ? email : field === 'clientMac' ? mac : 'Test') });
    }
  }
  for (const body of invalid) {
    const { response, calls } = await registration({ body });
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(calls, { router: 0, budget: 0, db: 0, mail: 0 });
  }
});

test('Email HTTP: exact length boundaries, trimmed fields and Unicode names remain accepted', async () => {
  const email = 'a'.repeat(64) + '@' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(61);
  for (const body of [
    { email, clientMac: mac, phone: '1'.repeat(64), fullName: 'N'.repeat(200) },
    { email: ' Recipient@Example.Invalid ', clientMac: mac, phone: '  ', fullName: '  Jörg Müller  ' }
  ]) {
    const { response, calls } = await registration({ body });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(calls, { router: 1, budget: 1, db: 0, mail: 0 });
  }
});

test('Email HTTP: invalid registration field types stop before all side effects', async () => {
  for (const field of ['email', 'phone', 'fullName', 'clientMac', 'isHolidayGuest']) {
    for (const value of (field === 'isHolidayGuest' ? [null, 0, 1, 'false', 'true', {}, []] : [null, 0, 1, false, true, {}, []])) {
      const { response, calls } = await registration({ body: { email: 'recipient@example.invalid', clientMac: mac, [field]: value } });
      assert.equal(response.statusCode, 400, field + ': ' + JSON.stringify(value));
      assert.deepEqual(calls, { router: 0, budget: 0, db: 0, mail: 0 });
    }
  }
});

test('Email HTTP: valid optional strings and boolean guest types reach authorization and budget', async () => {
  for (const isHolidayGuest of [false, true]) {
    const { response, calls } = await registration({ body: { email: 'recipient@example.invalid', clientMac: mac, phone: '', fullName: 'Test Guest', isHolidayGuest } });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(calls, { router: 1, budget: 1, db: 0, mail: 0 });
  }
});

test('Email HTTP: malformed MAC and missing recipient stop before router and side effects', async () => {
  for (const body of [{ email: 'recipient@example.invalid', clientMac: 'invalid' }, { clientMac: mac }]) {
    const { response, calls } = await registration({ body });
    assert.equal(response.statusCode, 400); assert.deepEqual(calls, { router: 0, budget: 0, db: 0, mail: 0 });
  }
});
test('Email HTTP: foreign source and spoofed forwarding headers cannot authorize a target', async () => {
  for (const trustProxy of [false, ['127.0.0.1/32']] as const) {
    const { response, calls } = await registration({ source: '203.0.113.9', trustProxy: trustProxy === false ? false : [...trustProxy],
      headers: { 'x-forwarded-for': ip, 'x-real-ip': ip, forwarded: 'for=' + ip },
      body: { email: 'recipient@example.invalid', clientMac: mac, clientIp: ip, sourceIp: ip } });
    assert.equal(response.statusCode, 403); assert.deepEqual(calls, { router: 0, budget: 0, db: 0, mail: 0 });
  }
});
test('Email HTTP: absent, mismatched and foreign router identities stop before budget, DB and mail', async () => {
  for (const host of [null, { address: ip, 'mac-address': mac.replace(/21$/, '22') },
    { address: '192.168.10.22', 'mac-address': mac }, { address: '203.0.113.9', 'mac-address': mac }]) {
    const { response, calls } = await registration({ host });
    assert.equal(response.statusCode, 403); assert.deepEqual(calls, { router: 1, budget: 0, db: 0, mail: 0 });
  }
});
test('Email HTTP: router failure fails closed with sanitized 503', async () => {
  const { response, calls } = await registration({ routerError: true });
  assert.equal(response.statusCode, 503); assert.deepEqual(calls, { router: 1, budget: 0, db: 0, mail: 0 });
});
test('Email HTTP: direct, mapped and trusted-proxy target IPs reach budget only after authorization', async () => {
  for (const options of [{ source: ip }, { source: '::ffff:' + ip },
    { source: '127.0.0.1', trustProxy: ['127.0.0.1/32'], headers: { 'x-forwarded-for': ip } }]) {
    const { response, calls } = await registration(options);
    assert.equal(response.statusCode, 503); assert.deepEqual(calls, { router: 1, budget: 1, db: 0, mail: 0 });
  }
});
test('Email HTTP: exhausted budget returns Retry-After and prevents all downstream changes', async () => {
  const { response, calls } = await registration({ blockedBudget: true });
  assert.equal(response.statusCode, 429); assert.equal(response.headers['retry-after'], '60');
  assert.deepEqual(calls, { router: 1, budget: 1, db: 0, mail: 0 });
});

type LinkOptions = { source?: string; method?: 'GET' | 'HEAD' | 'POST'; valid?: boolean; verified?: boolean;
  origin?: string | null; headers?: Record<string, string | string[]>; tokenValue?: string;
  contentType?: string; payload?: string; failure?: 'select' | 'transaction' | 'activation' };
async function emailLink(path: string, options: LinkOptions = {}) {
  const calls = { selects: 0, transactions: 0, updates: [] as { text: string; values: unknown[] }[], activations: [] as number[][] };
  const target = { otpId: 31, registrationId: 41, deviceId: 51, consumed: false,
    registrationStatus: options.verified ? 'verified' : 'pending', deviceStatus: options.verified ? 'verified' : 'pending',
    requestType: 'initial', expiresAt: new Date(Date.now() + 600000) };
  const client = { async query(query: string | { text: string }, values: unknown[] = []) {
    const text = typeof query === 'string' ? query : query.text;
    if (text.trimStart().startsWith('UPDATE')) { calls.updates.push({ text, values }); return { rows: [] }; }
    return { rows: text.includes('AS "otpId"') ? [target] : [] };
  } };
  const pool = { async query() { calls.selects++; if (options.failure === 'select') throw new Error(marker); return { rows: options.valid === false ? [] : [target] }; } };
  const withTransaction = async (work: (tx: unknown) => Promise<unknown>) => {
    calls.transactions++; if (options.failure === 'transaction') throw new Error(marker); return work(client);
  };
  const routes = load('prod-src-routes-email-verify.ts', { '../db/prod-src-db-index.js': { pool, withTransaction },
    './prod-src-routes-activate-hotspot-access.js': { async activateAndLoginHotspotAccess(registrationId: number, _logger: unknown, deviceId: number) {
      calls.activations.push([registrationId, deviceId]); if (options.failure === 'activation') throw new Error(marker);
    } } });
  const app = Fastify({ logger: false, trustProxy: false });
  // Match the production server's global protection, including parser errors.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    return payload;
  });
  try {
    await routes.emailVerifyRoutes(app);
    const method = options.method ?? 'POST';
    const headers: Record<string, string | string[]> = {
      ...(method === 'POST' ? { 'content-type': options.contentType ?? 'text/plain',
        ...(options.origin === null ? {} : { origin: options.origin ?? config.verifyPublicBaseUrl }),
        'sec-fetch-site': 'same-origin' } : {}), ...options.headers
    };
    const response = await app.inject({ method,
      url: path + '?token=' + encodeURIComponent(options.tokenValue ?? token) + '&registrationId=999&deviceId=998',
      remoteAddress: options.source ?? '203.0.113.80', headers,
      ...(method === 'POST' ? { payload: options.payload ?? '\n' } : {}) });
    assert.match(String(response.headers['cache-control']), /no-store/);
    assert.equal(response.body.includes(marker), false);
    return { response, calls };
  } finally { await app.close(); }
}
test('Email link: repeated GET and HEAD never read DB, verify or activate', async () => {
  for (const path of ['/email/verify', '/email/connect']) for (const method of ['GET', 'HEAD'] as const) {
    for (let repeat = 0; repeat < 2; repeat++) {
      const { response, calls } = await emailLink(path, { method });
      assert.equal(response.statusCode, 200); assert.equal(calls.selects, 0); assert.equal(calls.transactions, 0);
      assert.deepEqual(calls.updates, []); assert.deepEqual(calls.activations, []);
      assert.equal(response.headers['referrer-policy'], 'no-referrer');
      if (method === 'GET') assert.match(response.body, /<form method="post"/);
      else assert.equal(response.body, '');
    }
  }
});
test('Email link: explicit POST verifies outside WLAN without replacing target IP', async () => {
  for (const origin of [config.publicBaseUrl, config.verifyPublicBaseUrl]) {
    const { response, calls } = await emailLink('/email/verify', { origin });
    assert.equal(response.statusCode, 200, response.body); assert.equal(calls.transactions, 1);
    assert.equal(calls.updates.length, 3); assert.deepEqual(calls.activations, []);
    for (const update of calls.updates) assert.equal(update.text.includes('last_ip'), false);
  }
});
test('Email link: POST activation on same or different receiver uses stored target IDs, never query IDs', async () => {
  for (const source of [ip, '203.0.113.80']) {
    const { response, calls } = await emailLink('/email/connect', { source, verified: true });
    assert.equal(response.statusCode, 200, response.body); assert.deepEqual(calls.activations, [[41, 51]]);
    assert.deepEqual(calls.updates, []);
  }
});
test('Email link: unresolved or expired token and unverified target cannot activate or mutate through POST', async () => {
  for (const [path, valid, verified] of [['/email/verify', false, false], ['/email/connect', false, true], ['/email/connect', true, false]] as const) {
    const { response, calls } = await emailLink(path, { valid, verified });
    assert.equal(response.statusCode, 400); assert.deepEqual(calls.activations, []);
    assert.deepEqual(calls.updates, []); assert.equal(calls.transactions, 0);
  }
});
test('Email link: missing, foreign, null, combined, duplicate and cross-site origins stop before DB', async () => {
  const rejected: LinkOptions[] = [{ origin: null }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
    { origin: config.verifyPublicBaseUrl + ', ' + config.publicBaseUrl },
    { headers: { origin: [config.verifyPublicBaseUrl, config.verifyPublicBaseUrl] } },
    { headers: { 'sec-fetch-site': 'cross-site' } }];
  for (const path of ['/email/verify', '/email/connect']) for (const options of rejected) {
    const { response, calls } = await emailLink(path, options);
    assert.equal(response.statusCode, 403); assert.equal(calls.selects, 0); assert.equal(calls.transactions, 0);
    assert.deepEqual(calls.updates, []); assert.deepEqual(calls.activations, []);
  }
});
test('Email link: malformed tokens cannot reach DB or inject HTML', async () => {
  for (const tokenValue of ['', 'short', '<script>alert(1)</script>', 'A'.repeat(44)]) {
    for (const method of ['GET', 'POST'] as const) {
      const { response, calls } = await emailLink('/email/verify', { tokenValue, method });
      assert.equal(response.statusCode, 400); assert.equal(calls.selects, 0);
      assert.deepEqual(calls.updates, []); assert.deepEqual(calls.activations, []);
      assert.equal(response.body.includes('<script>'), false);
    }
  }
});
test('Email link: unsupported form types and malformed JSON stop before DB', async () => {
  for (const [contentType, payload, expected] of [['application/x-www-form-urlencoded', 'x=1', 415], ['application/json', '{', 400]] as const) {
    const { response, calls } = await emailLink('/email/verify', { contentType, payload });
    assert.equal(response.statusCode, expected); assert.equal(calls.selects, 0);
    assert.deepEqual(calls.updates, []); assert.deepEqual(calls.activations, []);
  }
});
test('Email link: unexpected lookup, verification and activation errors are sanitized', async () => {
  for (const [path, failure, expected] of [['/email/verify', 'select', 503], ['/email/verify', 'transaction', 400], ['/email/connect', 'activation', 502]] as const) {
    const { response } = await emailLink(path, { failure, verified: true });
    assert.equal(response.statusCode, expected); assert.equal(response.body.includes(marker), false);
  }
});
