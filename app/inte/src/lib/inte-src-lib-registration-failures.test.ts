import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { Writable } from 'node:stream';
import * as crypto from 'node:crypto';
import ts from 'typescript';
import Fastify, { LogController } from 'fastify';
import * as otpCrypto from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import { installHttpErrorHandler } from '../../../prod/src/lib/prod-src-lib-http-errors.js';

const secret = 'PRIVATE_REGISTRATION_SQL_PASSWORD_TOKEN';
const mac = ['02', '00', '00', '00', '00', '31'].join(':');
const source = readFileSync('prod/src/routes/prod-src-routes-register.ts', 'utf8');
const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const stages = ['budget', 'transaction_begin', 'identity_lock', 'device_lock', 'registration_lock',
  'active_lookup', 'pending_lookup', 'cancel_otp', 'cancel_device', 'access_lookup',
  'additional_limit', 'resend_lookup', 'resend_update', 'pending_registration_lookup',
  'registration_insert', 'device_upsert', 'otp_eligibility', 'otp_invalidate', 'otp_insert', 'commit'] as const;
const businessStages = ['active_device', 'device_limit', 'guest_type_conflict', 'inactive_registration', 'inactive_device'] as const;

async function scenario(stage: typeof stages[number] | typeof businessStages[number], level: string) {
  const business = (businessStages as readonly string[]).includes(stage);
  const calls = { mail: 0, transaction: 0, commits: 0, hit: 0 };
  const logs: string[] = [];
  const fail = () => { calls.hit++; throw Object.assign(new Error(secret), { query: secret, detail: secret,
    cause: { code: 'ECONNREFUSED', detail: secret } }); };
  const visit = (name: string) => { if (stage === name) fail(); };
  const resend = stage.startsWith('resend_') || stage === 'guest_type_conflict' || stage === 'inactive_registration';
  const correction = stage.startsWith('cancel_');
  const tx = {
    async query(query: string | { text: string }) {
      const text = (typeof query === 'string' ? query : query.text).replace(/\s+/g, ' ').trim();
      if (text.startsWith('SET LOCAL')) return { rows: [] };
      if (text.includes('pg_advisory_xact_lock')) {
        visit(text.includes('email-identity') ? 'identity_lock' : text.includes('email-device') ? 'device_lock' : 'registration_lock');
        return { rows: [] };
      }
      if (text.startsWith('SELECT r.id FROM public.registrations r WHERE')) return { rows: [{ id: 21 }] };
      if (text.startsWith('SELECT r.id AS registration_id, d.id AS device_id, h.ends_at')) {
        visit('active_lookup'); return { rows: stage === 'active_device' ? [{ registration_id: 21, device_id: 31, ends_at: new Date(Date.now() + 60000) }] : [] };
      }
      if (text.startsWith('SELECT r.id AS registration_id, d.id AS device_id, o.email')) {
        visit('pending_lookup'); return { rows: resend || correction ? [{ registration_id: 21, device_id: 31,
          email: correction ? 'old@example.test' : 'guest@example.test', request_type: 'initial' }] : [] };
      }
      if (text.startsWith('UPDATE public.email_otps')) { visit('cancel_otp'); return { rows: [] }; }
      if (text.startsWith('UPDATE public.registration_devices')) { visit('cancel_device'); return { rows: [] }; }
      if (text.startsWith('SELECT r.id, r.access_duration_hours')) {
        visit('access_lookup'); return { rows: stage === 'additional_limit' || stage === 'device_limit' ? [{ id: 21, access_duration_hours: 24, ends_at: new Date(Date.now() + 60000) }] : [] };
      }
      if (text.startsWith('SELECT count(*)::integer AS count')) { visit('additional_limit'); return { rows: [{ count: stage === 'device_limit' ? 3 : 1 }] }; }
      if (text.startsWith('SELECT id, is_holiday_guest')) {
        visit('resend_lookup'); return { rows: stage === 'inactive_registration' ? [] : [{ id: 21, is_holiday_guest: stage === 'guest_type_conflict', access_duration_hours: 24 }] };
      }
      if (text.startsWith('UPDATE public.registrations')) { visit('resend_update'); return { rows: [] }; }
      if (text.startsWith('SELECT DISTINCT r.id AS registration_id, d.id AS device_id FROM public.registrations r JOIN')) { visit('pending_registration_lookup'); return { rows: [] }; }
      if (text.startsWith('INSERT INTO public.registrations')) { visit('registration_insert'); return { rows: [{ id: 21 }] }; }
      if (text.startsWith('INSERT INTO public.registration_devices')) { visit('device_upsert'); return { rows: stage === 'inactive_device' ? [] : [{ id: 31 }] }; }
      if (text.startsWith('SELECT d.id FROM public.registrations r')) { visit('otp_eligibility'); return { rows: [{ id: 31 }] }; }
      if (text.startsWith('UPDATE email_otps SET consumed')) { visit('otp_invalidate'); return { rows: [] }; }
      if (text.startsWith('INSERT INTO email_otps')) { visit('otp_insert'); return { rows: [] }; }
      throw new Error('Unrecognised registration SQL');
    }
  };
  const db = { async withTransaction(work: (transaction: typeof tx) => Promise<unknown>) {
    calls.transaction++; visit('transaction_begin');
    const result = await work(tx);
    visit('commit'); calls.commits++; return result;
  } };
  const access = {
    normalizeEmail: (value: string) => value.trim().toLowerCase(),
    normalizeMac: (value: string) => value.toUpperCase(),
    getClientIp: () => '192.168.10.31',
    assertDeviceLimit: (_maximum: number, count: number) => ({ activeDeviceCount: count, remainingDeviceSlots: 3 - count })
  };
  const modules: Record<string, unknown> = {
    '../prod-src-config.js': { config: { qr: { guestNetworkCidr: '192.168.10.0/24' }, mikrotik: {},
      otp: { length: 6, ttlMinutes: 10 }, security: { hotspotCredentialEncryptionKey: 'a'.repeat(64) },
      locale: 'de-CH', access: { maxDevicesPerAccess: 3 } } },
    '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: class {} },
    '../lib/prod-src-lib-sms-device-authorization.js': {
      createSmsDeviceAuthorization: () => async () => undefined, SmsDeviceAuthorizationError: class extends Error {} },
    '../lib/prod-src-lib-email-otp-crypto.js': otpCrypto,
    '../db/prod-src-db-index.js': { withTransaction: db.withTransaction, pool: {},
      sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.reduce((text, part, index) => text + '$' + index + part), values }) },
    '../lib/prod-src-lib-otp-security-budget.js': { sendBudgets: () => [],
      async reserveOtpBudgets() { if (stage === 'budget') fail(); return { allowed: true }; } },
    '../lib/prod-src-lib-credential-crypto.js': { createVerificationToken: () => 'A'.repeat(43),
      sha256: (value: string) => crypto.createHash('sha256').update(value).digest('hex') },
    '../lib/prod-src-lib-guest-access.js': access,
    '../lib/prod-src-lib-mail.js': { async dispatchOtpEmail() { calls.mail++; fail(); } }
  };
  const exports: Record<string, any> = {};
  new Script(javascript).runInNewContext({ exports, module: { exports }, Date, Error, Buffer, URL,
    require(name: string) { if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected dependency: ' + name); return modules[name]; }
  }, { timeout: 1000 });
  const stream = new Writable({ write(chunk, _encoding, callback) { logs.push(String(chunk)); callback(); } });
  const app = Fastify({ logger: { level, stream }, logController: new LogController({ disableRequestLogging: true }) });
  installHttpErrorHandler(app);
  try {
    await exports.registerRoutes(app);
    const response = await app.inject({ method: 'POST', url: '/register', remoteAddress: '192.168.10.31',
      payload: { email: 'guest@example.test', clientMac: mac } });
    assert.equal(calls.hit, business ? 0 : 1, 'The intended failure must actually be reached: ' + stage);
    assert.equal(response.statusCode, business ? 409 : 503, stage + ': ' + response.body);
    assert.equal(response.json().status, 'error');
    assert.equal((response.body + logs.join('')).includes(secret), false, stage);
    assert.equal(calls.mail, 0, 'No dispatch after failure: ' + stage);
    assert.equal(calls.commits, 0, 'No successful commit after failure: ' + stage);
    assert.equal(calls.transaction, stage === 'budget' ? 0 : 1, stage);
    if (business) {
      assert.deepEqual(response.json(), { status: 'error',
        message: 'Die Codeanforderung konnte nicht abgeschlossen werden. Bitte prüfe die Angaben oder verwende einen bereits erhaltenen Bestätigungslink.' });
    } else assert.match(response.json().message, /vorübergehend/);
  } finally { await app.close(); }
}

for (const level of ['debug', 'info', 'warn', 'error']) {
  test(`Registration privacy: business rejections have identical public bodies at ${level}`, async () => {
    for (const stage of businessStages) await scenario(stage, level);
  });
  test(`Registration failures: all persistence phases sanitize HTTP and logs at ${level}`, async () => {
    for (const stage of stages) await scenario(stage, level);
  });
}
