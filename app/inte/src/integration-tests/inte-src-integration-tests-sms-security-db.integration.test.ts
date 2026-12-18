import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { PublicHttpError } from '../../../prod/src/lib/prod-src-lib-http-errors.js';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import { createSmsSender } from '../../../prod/src/lib/prod-src-lib-sms.js';
import { smsBudgetKey, smsSendBudgets, smsVerificationBudgets, type EnabledSmsConfig, type SmsRegistrationDeps } from '../../../prod/src/lib/prod-src-lib-sms-registration.js';
import { smsRegistrationRoutes } from '../../../prod/src/routes/prod-src-routes-sms-registration.js';
import { captureLogger, sevenKey, randomTestMac, randomTestPhone, startMockSmsGateway } from './inte-src-integration-tests-sms-test-support.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
  assert.ok(config.sms.enabled);
});
after(async () => { await pool.end(); });

async function scenario(overrides: Partial<EnabledSmsConfig>, run: (s: {
  sms: EnabledSmsConfig; phone: () => string; mac: () => string;
  gateway: Awaited<ReturnType<typeof startMockSmsGateway>>;
  log: ReturnType<typeof captureLogger>; routeLogs: Record<string, unknown>[];
  make: (overrides?: Partial<SmsRegistrationDeps>) => Promise<FastifyInstance>;
  keys: () => string[];
}) => Promise<void>): Promise<void> {
  assert.ok(config.sms.enabled);
  const sms: EnabledSmsConfig = { ...config.sms, otpHmacSecret: randomBytes(32).toString('hex'), ...overrides };
  const phones = new Set<string>(); const macs = new Set<string>();
  const apps: FastifyInstance[] = [];
  const gateway = await startMockSmsGateway();
  const log = captureLogger(); const routeLogs: Record<string, unknown>[] = [];
  const keys = () => [...new Set([smsBudgetKey(sms.otpHmacSecret, 'send-global-hour', []),
    smsBudgetKey(sms.otpHmacSecret, 'send-global-day', []),
    ...[...phones].flatMap(p => [...macs].flatMap(m =>
      [...smsSendBudgets(sms, p, m), ...smsVerificationBudgets(sms, p, m)].map(b => b.key)))])];
  const make = async (changes: Partial<SmsRegistrationDeps> = {}) => {
    const instance = Fastify({ logger: { level: 'debug', stream: {
      write(line: string) { routeLogs.push(JSON.parse(line) as Record<string, unknown>); }
    } }, logController: new LogController({ disableRequestLogging: true }) });
    apps.push(instance);
    await instance.register(smsRegistrationRoutes({
      pool, sms, sender: createSmsSender(sms, 'production', gateway.transport, log.logger),
      // Test-only authorization double; router identity checks are tested separately.
      authorizeDevice: async () => undefined,
      activate: async () => ({ status: 'ok', mock: true }),
      guestWifiSsid: config.guestWifiSsid, publicBaseUrl: config.publicBaseUrl,
      maxDevicesPerAccess: config.access.maxDevicesPerAccess, locale: config.locale, logger: log.logger, ...changes
    }));
    return instance;
  };
  try {
    await run({ sms, gateway, log, routeLogs, make, keys,
      phone: () => { const p = randomTestPhone(); phones.add(p); return p; },
      mac: () => { const m = randomTestMac(); macs.add(m); return m; } });
  } finally {
    try { for (const instance of apps) await instance.close(); } finally {
      try {
        await pool.query('DELETE FROM public.registrations WHERE phone=ANY($1::text[])', [[...phones]]);
        await pool.query('DELETE FROM public.sms_otp_security_budgets WHERE budget_key=ANY($1::text[])', [keys()]);
      } finally { await gateway.close(); }
    }
  }
}
async function post(app: FastifyInstance, url: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url, payload, remoteAddress: '192.0.2.10' });
}

test('SMS eligibility DB: invalid dispatch and inactive or mismatched access never consume a correct code', { timeout: 20000 }, async () => {
  await scenario({ sendMaxPerHour: 100 }, async s => {
    let activations = 0;
    const app = await s.make({ activate: async () => { activations++; return { status: 'ok' }; } });
    for (const mode of ['pending', 'rejected', 'revoked', 'expired_access', 'wrong_method', 'wrong_purpose', 'cancelled_device']) {
      const clientMac = s.mac();
      const issued = await post(app, '/sms/register', { phone: s.phone(), clientMac });
      assert.equal(issued.statusCode, 202, issued.body);
      const { challengeId } = issued.json();
      const persisted = (await pool.query(
        'SELECT registration_id,device_id FROM public.sms_otp_challenges WHERE id=$1', [challengeId])).rows[0];
      assert.ok(persisted, 'Issued challenge must exist in the test database');
      const { registration_id: registrationId, device_id: deviceId } = persisted;
      const code = s.gateway.lastCode();
      let revocationId: string | undefined;
      try {
        if (mode === 'pending' || mode === 'rejected') await pool.query(
          'UPDATE public.sms_otp_challenges SET dispatch_status=$2,accepted_at=NULL WHERE id=$1', [challengeId, mode]);
        if (mode === 'expired_access') await pool.query(
          "UPDATE public.registrations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [registrationId]);
        if (mode === 'wrong_method') await pool.query("UPDATE public.registrations SET registration_method='qr' WHERE id=$1", [registrationId]);
        if (mode === 'wrong_purpose') await pool.query("UPDATE public.sms_otp_challenges SET purpose='additional_device' WHERE id=$1", [challengeId]);
        if (mode === 'cancelled_device') await pool.query("UPDATE public.registration_devices SET status='cancelled' WHERE id=$1", [deviceId]);
        if (mode === 'revoked') {
          revocationId = randomUUID();
          await pool.query(`WITH operation AS (
            INSERT INTO public.guest_access_operations(id,registration_id,idempotency_key,requested_by)
            VALUES($2::uuid,$1::integer,$2::text,'test:sms-eligibility') RETURNING id
          ) UPDATE public.registrations SET access_revoked_at=clock_timestamp(),
            access_revocation_operation_id=operation.id FROM operation WHERE registrations.id=$1`, [registrationId, revocationId]);
        }
        const snapshot = async () => (await pool.query(`SELECT to_jsonb(r) AS registration,to_jsonb(d) AS device,to_jsonb(c) AS challenge
          FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
          JOIN public.sms_otp_challenges c ON c.device_id=d.id WHERE c.id=$1`, [challengeId])).rows;
        const before = await snapshot();
        assert.equal(before.length, 1);
        const response = await post(app, '/sms/verify', { challengeId, clientMac, code });
        const dispatchBlocked = mode === 'pending' || mode === 'rejected';
        assert.equal(response.statusCode, dispatchBlocked ? 400 : 409, mode + ': ' + response.body);
        assert.equal(response.json().reason, dispatchBlocked ? 'challenge_not_found' : 'registration_inactive');
        assert.equal(activations, 0);
        assert.deepEqual(await snapshot(), before, mode + ': no code consumption, attempt increment or status change');
      } finally {
        if (revocationId) {
          await pool.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [registrationId]);
          await pool.query('DELETE FROM public.guest_access_operations WHERE id=$1', [revocationId]);
        }
      }
    }
  });
});

test('SMS security DB: resend preserves verification budgets and budget expiry restores access', async () => {
  await scenario({ otpMaxAttempts: 2, sendMaxPerPhoneHour: 10, sendMaxPerDeviceHour: 10, sendMaxPerHour: 100 }, async s => {
    const app = await s.make(); const phone = s.phone(); const clientMac = s.mac();
    const first = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(first.statusCode, 202, first.body);
    const code = s.gateway.lastCode(); const wrong = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
    assert.equal((await post(app, '/sms/verify', { challengeId: first.json().challengeId, clientMac, code: wrong })).statusCode, 400);
    await pool.query('UPDATE public.sms_otp_security_budgets SET expires_at=clock_timestamp()-interval \'1 second\' WHERE budget_key=$1',
      [smsBudgetKey(s.sms.otpHmacSecret, 'send-phone-cooldown', [phone])]);
    const second = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(second.statusCode, 202, second.body);
    const next = s.gateway.lastCode(); const nextWrong = (next[0] === 'A' ? 'B' : 'A') + next.slice(1);
    assert.equal((await post(app, '/sms/verify', { challengeId: second.json().challengeId, clientMac, code: nextWrong })).statusCode, 400);
    const denied = await post(app, '/sms/verify', { challengeId: second.json().challengeId, clientMac, code: next });
    assert.equal(denied.statusCode, 429, denied.body);
    assert.equal(denied.json().reason, 'rate_limited');
    assert.ok(Number(denied.headers['retry-after']) > 0);
    const pair = smsVerificationBudgets(s.sms, phone, clientMac)[0]!;
    assert.equal((await pool.query('SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1', [pair.key])).rows[0].used, 2);
    const row = (await pool.query('SELECT status,attempt_count FROM public.sms_otp_challenges WHERE id=$1', [second.json().challengeId])).rows[0];
    assert.equal(row.status, 'pending'); assert.equal(row.attempt_count, 1);
    await pool.query('UPDATE public.sms_otp_security_budgets SET expires_at=clock_timestamp()-interval \'1 second\' WHERE budget_key=ANY($1::text[])',
      [smsVerificationBudgets(s.sms, phone, clientMac).map(b => b.key)]);
    const restored = await post(app, '/sms/verify', { challengeId: second.json().challengeId, clientMac, code: next });
    assert.equal(restored.statusCode, 200, restored.body);
  });
});

test('SMS security DB: global send limit spans identities and denied reservations roll back all budgets', async () => {
  await scenario({ sendMaxPerHour: 2, sendMaxPerPhoneHour: 10, sendMaxPerDeviceHour: 10 }, async s => {
    const app = await s.make();
    for (let i = 0; i < 2; i++) {
      const accepted = await post(app, '/sms/register', { phone: s.phone(), clientMac: s.mac() });
      assert.equal(accepted.statusCode, 202, accepted.body);
    }
    const phone = s.phone(); const clientMac = s.mac();
    const snapshot = async () => (await pool.query('SELECT budget_key,used,expires_at FROM public.sms_otp_security_budgets WHERE budget_key=ANY($1::text[]) ORDER BY budget_key', [s.keys()])).rows;
    const before = await snapshot();
    const denied = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(denied.statusCode, 429, denied.body);
    assert.equal(denied.json().reason, 'rate_limited');
    assert.ok(Number(denied.headers['retry-after']) > 0);
    assert.deepEqual(await snapshot(), before);
    assert.equal(s.gateway.requests.length, 2);
    assert.equal((await pool.query('SELECT id FROM public.registrations WHERE phone=$1', [phone])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM public.sms_otp_challenges WHERE phone=$1', [phone])).rowCount, 0);
  });
});

test('SMS security DB: parallel wrong codes cannot exceed the attempt limit or activate', { timeout: 20000 }, async () => {
  await scenario({ otpMaxAttempts: 3 }, async s => {
    let activations = 0;
    const app = await s.make({ activate: async () => { activations += 1; return {}; } });
    const clientMac = s.mac();
    const issued = await post(app, '/sms/register', { phone: s.phone(), clientMac });
    assert.equal(issued.statusCode, 202, issued.body);
    const code = s.gateway.lastCode(); const wrong = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
    const results = await Promise.all(Array.from({ length: 8 }, () => post(app, '/sms/verify', {
      challengeId: issued.json().challengeId, clientMac, code: wrong
    })));
    for (const response of results) {
      assert.ok([400, 429].includes(response.statusCode), response.body);
      assert.ok(['code_invalid', 'code_locked', 'rate_limited'].includes(response.json().reason), response.body);
    }
    const row = (await pool.query('SELECT attempt_count,status FROM public.sms_otp_challenges WHERE id=$1', [issued.json().challengeId])).rows[0];
    assert.equal(row.attempt_count, 3); assert.equal(row.status, 'locked');
    assert.equal(activations, 0);
  });
});

test('SMS security DB: device limit during activation is a typed 409, not a 502', async () => {
  await scenario({}, async s => {
    const phone = s.phone(); const clientMac = s.mac();
    const app = await s.make({ activate: async () => { throw new PublicHttpError('device_limit_reached'); } });
    const issued = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(issued.statusCode, 202, issued.body);
    const code = s.gateway.lastCode();
    const limited = await post(app, '/sms/verify', { challengeId: issued.json().challengeId, clientMac, code });
    assert.equal(limited.statusCode, 409, limited.body);
    assert.equal(limited.json().reason, 'device_limit_reached');
  });
});

test('SMS security DB: a challenge retired while the SMS is in flight answers 409 and is never marked accepted', async () => {
  await scenario({}, async s => {
    const phone = s.phone(); const clientMac = s.mac();
    const sender = { send: async (input: { reference: string }) => {
      await pool.query("UPDATE public.sms_otp_challenges SET status='cancelled' WHERE id=$1", [input.reference]);
    } };
    const app = await s.make({ sender: sender as unknown as SmsRegistrationDeps['sender'] });
    const response = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(response.statusCode, 409, response.body);
    const row = (await pool.query("SELECT status, dispatch_status FROM public.sms_otp_challenges WHERE phone=$1", [phone])).rows[0];
    assert.equal(row.status, 'cancelled'); assert.equal(row.dispatch_status, 'pending');
  });
});

test('SMS security DB: all log levels and HTTP errors exclude OTP, SMS text and secrets, including route failures', async () => {
  await scenario({}, async s => {
    const phone = s.phone(); const clientMac = s.mac();
    const marker = 'SENSITIVE_ERROR_CANARY'; const responses: string[] = [];
    const app = await s.make({ activate: async () => {
      throw new Error([marker, phone, s.gateway.lastCode(), sevenKey(s.sms), s.sms.otpHmacSecret].join(' '));
    } });
    const issued = await post(app, '/sms/register', { phone, clientMac });
    assert.equal(issued.statusCode, 202, issued.body); responses.push(issued.body);
    const code = s.gateway.lastCode(); const text = s.gateway.requests[0]!.body.text;
    const failed = await post(app, '/sms/verify', { challengeId: issued.json().challengeId, clientMac, code });
    assert.equal(failed.statusCode, 502, failed.body); responses.push(failed.body);
    const failingPool = { query: async () => { throw new Error([marker, phone, code, text, sevenKey(s.sms), s.sms.otpHmacSecret].join(' ')); } } as unknown as Pool;
    const broken = await s.make({ pool: failingPool });
    const unavailable = await post(broken, '/sms/register', { phone, clientMac });
    assert.equal(unavailable.statusCode, 503, unavailable.body); responses.push(unavailable.body);
    assert.ok(s.routeLogs.some(row => row.event === 'guest_sms_register_failed'));
    assert.ok(s.log.entries.some(row => row.fields.event === 'guest_sms_activation_failed'));
    const allLogs = JSON.stringify([s.log.entries, s.routeLogs]);
    for (const secret of [code, text, marker, sevenKey(s.sms), s.sms.otpHmacSecret]) {
      assert.equal(allLogs.includes(secret), false);
      assert.equal(JSON.stringify(responses).includes(secret), false);
    }
    const nonDebug = JSON.stringify([s.log.entries.filter(row => row.level !== 'debug'),
      s.routeLogs.filter(row => row.level !== 20)]);
    for (const number of [phone, phone.slice(1), '00' + phone.slice(1)]) {
      assert.equal(nonDebug.includes(number), false);
      assert.equal(JSON.stringify(responses).includes(number), false);
    }
    assert.ok(s.log.entries.some(row => row.level === 'debug' && row.fields.phoneNumber === phone));
  });
});

test('SMS daily DB: shared cap survives hourly expiry, rolls back denial and resets only after daily expiry', { timeout: 20000 }, async () => {
  await scenario({ sendMaxPerDay: 2, sendMaxPerHour: 100 }, async s => {
    const firstApp = await s.make(); const secondApp = await s.make();
    const dayKey = smsBudgetKey(s.sms.otpHmacSecret, 'send-global-day', []);
    const hourKey = smsBudgetKey(s.sms.otpHmacSecret, 'send-global-hour', []);
    const day = async () => (await pool.query('SELECT used,expires_at FROM public.sms_otp_security_budgets WHERE budget_key=$1', [dayKey])).rows[0];
    const first = await post(firstApp, '/sms/register', { phone: s.phone(), clientMac: s.mac() });
    assert.equal(first.statusCode, 202, first.body);
    const initial = await day(); assert.equal(initial.used, 1);
    await pool.query("UPDATE public.sms_otp_security_budgets SET expires_at=clock_timestamp()-interval '1 second' WHERE budget_key=$1", [hourKey]);
    const second = await post(secondApp, '/sms/register', { phone: s.phone(), clientMac: s.mac() });
    assert.equal(second.statusCode, 202, second.body);
    const exhausted = await day(); assert.equal(exhausted.used, 2);
    assert.deepEqual(exhausted.expires_at, initial.expires_at);
    const phone = s.phone(); const clientMac = s.mac();
    const snapshot = async () => (await pool.query('SELECT budget_key,used,expires_at FROM public.sms_otp_security_budgets WHERE budget_key=ANY($1::text[]) ORDER BY budget_key', [s.keys()])).rows;
    const before = await snapshot();
    const denied = await post(firstApp, '/sms/register', { phone, clientMac });
    assert.equal(denied.statusCode, 429, denied.body);
    assert.equal(denied.json().reason, 'rate_limited');
    assert.ok(Number(denied.headers['retry-after']) > 3600);
    assert.ok(Number(denied.headers['retry-after']) <= 86400);
    assert.deepEqual(await snapshot(), before);
    assert.equal(s.gateway.requests.length, 2);
    assert.equal((await pool.query('SELECT id FROM public.registrations WHERE phone=$1', [phone])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM public.sms_otp_challenges WHERE phone=$1', [phone])).rowCount, 0);
    await pool.query("UPDATE public.sms_otp_security_budgets SET expires_at=clock_timestamp()-interval '1 second' WHERE budget_key=$1", [dayKey]);
    const restored = await post(secondApp, '/sms/register', { phone, clientMac });
    assert.equal(restored.statusCode, 202, restored.body);
    const renewed = await day(); assert.equal(renewed.used, 1);
    assert.ok(new Date(renewed.expires_at).getTime() > new Date(initial.expires_at).getTime());
    assert.equal(s.gateway.requests.length, 3);
  });
});

test('SMS daily DB: parallel requests across two app instances cannot exceed the shared daily cap', { timeout: 20000 }, async () => {
  await scenario({ sendMaxPerDay: 3, sendMaxPerHour: 100 }, async s => {
    const apps = [await s.make(), await s.make()];
    const inputs = Array.from({ length: 8 }, () => ({ phone: s.phone(), clientMac: s.mac() }));
    const results = await Promise.all(inputs.map((input, index) => post(apps[index % 2]!, '/sms/register', input)));
    assert.equal(results.filter(reply => reply.statusCode === 202).length, 3);
    assert.equal(results.filter(reply => reply.statusCode === 429).length, 5);
    assert.equal(s.gateway.requests.length, 3);
    const dayKey = smsBudgetKey(s.sms.otpHmacSecret, 'send-global-day', []);
    assert.equal((await pool.query('SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1', [dayKey])).rows[0].used, 3);
    for (const [index, reply] of results.entries()) {
      if (reply.statusCode !== 429) continue;
      const input = inputs[index]!;
      assert.equal(reply.json().reason, 'rate_limited');
      assert.ok(Number(reply.headers['retry-after']) > 0);
      const recipientKeys = smsSendBudgets(s.sms, input.phone, input.clientMac).slice(0, 3).map(budget => budget.key);
      assert.equal((await pool.query('SELECT budget_key FROM public.sms_otp_security_budgets WHERE budget_key=ANY($1::text[])', [recipientKeys])).rowCount, 0);
      assert.equal((await pool.query('SELECT id FROM public.registrations WHERE phone=$1', [input.phone])).rowCount, 0);
      assert.equal((await pool.query('SELECT id FROM public.sms_otp_challenges WHERE phone=$1', [input.phone])).rowCount, 0);
    }
  });
});
