import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import Fastify from 'fastify';
import { hashEmailOtp, normalizeEmailOtp, verifyEmailOtp } from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import { PublicHttpError } from '../../../prod/src/lib/prod-src-lib-http-errors.js';
import * as authorization from '../../../prod/src/lib/prod-src-lib-sms-device-authorization.js';

const key = 'ab'.repeat(32);
const mac = '02:11:22:33:44:55';
const context = { registrationId: 41, deviceId: 51, email: 'guest@example.invalid', purpose: 'initial_registration' as const, verifyTokenHash: 'cd'.repeat(32) };
type Options = { row?: Record<string, unknown>; body?: Record<string, unknown>; blocked?: boolean; budgetFailure?: boolean; missing?: boolean; vanished?: boolean; source?: string; headers?: Record<string, string>; host?: { address: string; 'mac-address': string } | null; routerFailure?: boolean; activationFailure?: boolean; activationLimit?: boolean; transactionFailure?: boolean };
async function verify(options: Options = {}) {
  const trace: string[] = [];
  const updates: { text: string; values: unknown[] }[] = [];
  const activations: number[][] = [];
  const row = { ...context, otpId: 31, codeHash: hashEmailOtp('NEX7K2', context, key), registrationStatus: 'pending', deviceStatus: 'pending', deviceMac: mac, requestType: 'initial', ...options.row };
  const pool = { async query() { trace.push('candidate'); return { rows: options.missing ? [] : [{ id: 31 }] }; } };
  const tx = {
    async query(query: string | { text: string }, values: unknown[] = []) {
      const text = (typeof query === 'string' ? query : query.text).trim();
      if (text.startsWith('UPDATE')) { trace.push('update'); updates.push({ text, values }); return { rows: [] }; }
      if (text.startsWith('SELECT') && text.includes('email_otps')) { trace.push('select'); return { rows: options.vanished ? [] : [row] }; }
      trace.push('execute'); return { rows: [] };
    }
  };
  const modules: Record<string, unknown> = {
    '../lib/prod-src-lib-sms-device-authorization.js': authorization,
    '../lib/prod-src-lib-http-errors.js': { PublicHttpError },
    '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: class {
      async findHotspotHost() {
        trace.push('router');
        if (options.routerFailure) throw new Error('PRIVATE_ROUTER_ERROR');
        return options.host === undefined ? { address: '192.168.10.21', 'mac-address': mac } : options.host;
      }
    } },
    '../prod-src-config.js': { config: { qr: { guestNetworkCidr: '192.168.10.0/24' }, mikrotik: {}, otp: { length: 6 }, security: { hotspotCredentialEncryptionKey: key }, guestWifiSsid: 'TestGuest' } },
    '../db/prod-src-db-index.js': { pool, withTransaction: async function (work: (value: typeof tx) => Promise<unknown>) { trace.push('transaction'); if (options.transactionFailure) throw new Error('PRIVATE_SQL_ERROR'); const result = await work(tx); trace.push('commit'); return result; } },
    '../lib/prod-src-lib-email-otp-crypto.js': { normalizeEmailOtp, verifyEmailOtp(...args: Parameters<typeof verifyEmailOtp>) { trace.push('hmac'); return verifyEmailOtp(...args); } },
    '../lib/prod-src-lib-guest-access.js': {
      normalizeEmail: (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : null,
      normalizeMac: (value: unknown) => typeof value === 'string' && /^([a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(value.trim()) ? value.trim().toUpperCase() : null,
      getClientIp: (request: { ip: string }) => request.ip
    },
    '../lib/prod-src-lib-otp-security-budget.js': {
      verificationBudgets: () => [],
      async reserveOtpBudgets() { trace.push('budget'); if (options.budgetFailure) throw new Error('PRIVATE_BUDGET_ERROR'); return { allowed: !options.blocked, retryAfter: 60 }; }
    },
    './prod-src-routes-activate-hotspot-access.js': { async activateAndLoginHotspotAccess(registrationId: number, _logger: unknown, deviceId: number) { trace.push('activate'); activations.push([registrationId, deviceId]); if (options.activationLimit) throw new PublicHttpError('device_limit_reached'); if (options.activationFailure) throw new Error('PRIVATE_ACTIVATION_ERROR'); return { status: 'ok' }; } }
  };
  const source = readFileSync(new URL('../../../../prod/src/routes/prod-src-routes-verify-email-otp.ts', import.meta.url), 'utf8');
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, any> = {};
  new Script(javascript).runInNewContext({ exports, Date, Error, Buffer, require(name: string) { if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected module: ' + name); return modules[name]; } }, { timeout: 1000 });
  const app = Fastify({ logger: false });
  try {
    await exports.verifyEmailOtpRoutes(app);
    const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: options.source ?? '192.168.10.21', headers: options.headers, payload: { registrationId: 41, deviceId: 51, email: context.email, code: 'NEX7K2', clientMac: mac, ...options.body } });
    return { response, trace, updates, activations };
  } finally { await app.close(); }
}

test('Email OTP HTTP: foreign source and spoofed body or forwarding IPs stop before DB and budgets', async () => {
  const result = await verify({ source: '203.0.113.9',
    headers: { 'x-forwarded-for': '192.168.10.21', 'x-real-ip': '192.168.10.21' },
    body: { clientIp: '192.168.10.21', sourceIp: '192.168.10.21' } });
  assert.equal(result.response.statusCode, 403);
  assert.deepEqual(result.trace, []);
  assert.deepEqual(result.updates, []);
  assert.deepEqual(result.activations, []);
});

test('Email OTP HTTP: absent or mismatched router identity and router failure stop before DB', async () => {
  for (const options of [{ host: null }, { host: { address: '192.168.10.22', 'mac-address': mac } }, { routerFailure: true }]) {
    const result = await verify(options);
    assert.equal(result.response.statusCode, options.routerFailure ? 503 : 403);
    assert.deepEqual(result.trace, ['router']);
    assert.deepEqual(result.updates, []);
    assert.deepEqual(result.activations, []);
    assert.equal(result.response.body.includes('PRIVATE_ROUTER_ERROR'), false);
  }
});

test('Email OTP HTTP: unexpected transaction errors are sanitized and cannot activate', async () => {
  const result = await verify({ transactionFailure: true });
  assert.equal(result.response.statusCode, 500);
  assert.equal(result.response.body.includes('PRIVATE_SQL_ERROR'), false);
  assert.deepEqual(result.updates, []);
  assert.deepEqual(result.activations, []);
});

test('Email OTP HTTP: activation failure preserves committed verification and supplies retry metadata', async () => {
  const result = await verify({ activationFailure: true });
  assert.equal(result.response.statusCode, 502);
  assert.equal(result.response.json().reason, 'activation_failed');
  assert.equal(result.response.json().retryable, true);
  assert.equal(result.response.json().registrationStatus, 'verified');
  assert.ok(result.trace.indexOf('commit') < result.trace.indexOf('activate'));
  assert.equal(result.response.body.includes('PRIVATE_ACTIVATION_ERROR'), false);
});

test('Email OTP HTTP: real HMAC verifies before updates and activation follows commit', async () => {
  for (const additional of [false, true]) {
    const additionalContext = { ...context, purpose: 'additional_device' as const };
    const result = await verify({ body: { code: ' nex7k2 ' }, row: additional ? { purpose: additionalContext.purpose, requestType: 'additional', registrationStatus: 'verified', codeHash: hashEmailOtp('NEX7K2', additionalContext, key) } : {} });
    assert.equal(result.response.statusCode, 200, result.response.body);
    assert.equal(result.response.json().requestType, additional ? 'additional' : 'initial');
    assert.deepEqual(result.activations, [[41, 51]]);
    assert.equal(result.updates.length, additional ? 2 : 3);
    assert.ok(result.updates[0].text.startsWith('UPDATE email_otps'));
    assert.ok(result.updates[0].text.includes('consumed = true'));
    assert.ok(result.trace.indexOf('router') < result.trace.indexOf('candidate'));
    assert.ok(result.trace.indexOf('hmac') < result.trace.indexOf('update'));
    assert.ok(result.trace.indexOf('commit') < result.trace.indexOf('activate'));
    assert.ok(result.trace.indexOf('execute') < result.trace.indexOf('select'));
  }
});

test('Email OTP HTTP: wrong code, plaintext and malformed hashes never update or activate', async () => {
  for (const options of [{ body: { code: 'NEX7K3' } }, { row: { codeHash: 'NEX7K2' } }, { row: { codeHash: '123456' } }, { row: { codeHash: 'email-hmac-v1$' + 'g'.repeat(64) } }]) {
    const result = await verify(options);
    assert.equal(result.response.statusCode, 400, result.response.body);
    assert.deepEqual(result.updates, []); assert.deepEqual(result.activations, []);
  }
});

test('Email OTP HTTP: tampered persisted HMAC context and mismatched request purpose are rejected', async () => {
  for (const row of [{ registrationId: 42 }, { deviceId: 52 }, { email: 'other@example.invalid' }, { verifyTokenHash: 'ef'.repeat(32) }, { verifyTokenHash: null }, { purpose: 'additional_device' }, { requestType: 'additional' }, { purpose: 'invalid' }]) {
    const result = await verify({ row });
    assert.equal(result.response.statusCode, 400, result.response.body);
    assert.deepEqual(result.updates, []); assert.deepEqual(result.activations, []);
  }
});

test('Email OTP HTTP: wrong MAC and inactive device or registration never update or activate', async () => {
  for (const row of [{ deviceMac: '02:11:22:33:44:66' }, { deviceStatus: 'cancelled' }, { registrationStatus: 'cancelled' }]) {
    const result = await verify({ row });
    assert.equal(result.response.statusCode, 400, result.response.body);
    assert.deepEqual(result.updates, []); assert.deepEqual(result.activations, []);
  }
});

test('Email OTP HTTP: malformed codes and IDs stop before database or budget access', async () => {
  for (const body of [{ code: 123456 }, { code: null }, { code: 'NEX' }, { code: 'NEX7' }, { code: 'NEX7K' }, { code: 'NEX7K23' }, { code: 'NE X7K' }, { code: 'OEX7K2' }, { code: 'NEX7K0' }, { code: 'NEX7K1' }, { code: 'NEX7KI' }, { code: 'NEX7KL' }, { registrationId: -1 }, { deviceId: 1.5 }, { registrationId: Number.MAX_SAFE_INTEGER + 1 }]) {
    const result = await verify({ body });
    assert.equal(result.response.statusCode, 400, result.response.body);
    assert.deepEqual(result.trace, []);
  }
});

test('Email OTP HTTP: exhausted or unavailable budgets prevent transaction and activation', async () => {
  for (const budgetFailure of [false, true]) {
    const result = await verify({ blocked: true, budgetFailure });
    assert.equal(result.response.statusCode, budgetFailure ? 503 : 429);
    if (!budgetFailure) assert.equal(result.response.headers['retry-after'], '60');
    assert.equal(result.response.body.includes('PRIVATE_BUDGET_ERROR'), false);
    assert.deepEqual(result.trace, ['router', 'candidate', 'budget']);
    assert.deepEqual(result.updates, []); assert.deepEqual(result.activations, []);
  }
});

test('Email OTP HTTP: missing candidate or disappeared transaction row never verifies or activates', async () => {
  for (const options of [{ missing: true }, { vanished: true }]) {
    const result = await verify(options);
    assert.equal(result.response.statusCode, 400);
    assert.equal(result.trace.includes('hmac'), false);
    assert.deepEqual(result.updates, []); assert.deepEqual(result.activations, []);
  }
});

test('Email OTP HTTP: device limit during activation is a typed 409, not a 502', async () => {
  const result = await verify({ activationLimit: true });
  assert.equal(result.response.statusCode, 409);
  assert.equal(result.response.json().reason, 'device_limit_reached');
  assert.equal(result.response.json().retryable, false);
});
