test('Email link DB: same or different receiver verifies only the token-bound WLAN target', async () => {
  for (const receiverIp of ['192.168.10.21', '203.0.113.80']) {
    const f = await fixture();
    const other = await fixture();
    const app = Fastify({ logger: false, trustProxy: false });
    try {
      await app.register(emailVerifyRoutes);
      const url = '/email/verify?token=' + encodeURIComponent(f.token) + '&registrationId=' + other.registrationId + '&deviceId=' + other.deviceId + '&clientMac=' + other.mac;
      for (const method of ['GET', 'HEAD'] as const) {
        const preview = await app.inject({ method, url, remoteAddress: receiverIp });
        assert.equal(preview.statusCode, 200, preview.body);
        const pending = (await pool.query('SELECT d.status,o.consumed FROM public.registration_devices d JOIN public.registrations r ON r.id=d.registration_id JOIN public.email_otps o ON o.device_id=d.id WHERE d.id=$1 AND o.id=$2', [f.deviceId, f.otpId])).rows[0];
        assert.equal(pending.status, 'pending');
        assert.equal(pending.consumed, false);
        if (method === 'HEAD') assert.equal(preview.body, '');
      }
      const headers = { origin: new URL(config.verifyPublicBaseUrl).origin,
        'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' };
      const response = await app.inject({ method: 'POST', url, remoteAddress: receiverIp, headers, payload: '\n' });
      assert.equal(response.statusCode, 200, response.body);
      const row = (await pool.query('SELECT d.registration_id,d.client_mac,d.status,d.verified_at,r.status AS registration_status,o.consumed,o.consumed_at FROM public.registration_devices d JOIN public.registrations r ON r.id=d.registration_id JOIN public.email_otps o ON o.device_id=d.id WHERE d.id=$1 AND o.id=$2', [f.deviceId, f.otpId])).rows[0];
      assert.equal(row.registration_id, f.registrationId);
      assert.equal(row.client_mac, f.mac);
      assert.equal(row.status, 'verified');
      assert.equal(row.registration_status, 'verified');
      assert.equal(row.consumed, true);
      assert.ok(row.consumed_at);
      const untouched = (await pool.query('SELECT d.status,o.consumed FROM public.registration_devices d JOIN public.email_otps o ON o.device_id=d.id WHERE d.id=$1 AND o.id=$2', [other.deviceId, other.otpId])).rows[0];
      assert.equal(untouched.status, 'pending');
      assert.equal(untouched.consumed, false);
      assert.equal((await pool.query('SELECT count(*)::integer AS count FROM public.hotspot_logins WHERE registration_id=ANY($1::integer[])', [[f.registrationId, other.registrationId]])).rows[0].count, 0);
      const replay = await app.inject({ method: 'POST', url, remoteAddress: receiverIp, headers, payload: '\n' });
      assert.equal(replay.statusCode, 200, replay.body);
      const unchanged = (await pool.query('SELECT d.verified_at,o.consumed_at FROM public.registration_devices d JOIN public.email_otps o ON o.device_id=d.id WHERE d.id=$1 AND o.id=$2', [f.deviceId, f.otpId])).rows[0];
      assert.equal(new Date(unchanged.verified_at).getTime(), new Date(row.verified_at).getTime());
      assert.equal(new Date(unchanged.consumed_at).getTime(), new Date(row.consumed_at).getTime());
    } finally {
      await app.close(); await f.close(); await other.close();
    }
  }
});

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import Fastify from 'fastify';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import { budgetKey, reserveOtpBudgets, sendBudgets, verificationBudgets } from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import { invalidateOpenOtpsForDevice } from '../../../prod/src/lib/prod-src-lib-guest-access.js';
import { verifyEmailOtpRoutes } from '../../../prod/src/routes/prod-src-routes-verify-email-otp.js';
import { emailVerifyRoutes } from '../../../prod/src/routes/prod-src-routes-email-verify.js';
import { hashEmailOtp } from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import { MikroTikClient } from '../../../prod/src/lib/prod-src-lib-mikrotik-client.js';

const secret = config.security.hotspotCredentialEncryptionKey;
const cleanupKeys = new Set<string>();
before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db, current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
});
after(async () => {
  try {
    if (cleanupKeys.size) await pool.query('DELETE FROM public.email_otp_security_budgets WHERE budget_key = ANY($1::text[])', [[...cleanupKeys]]);
  } finally { await pool.end(); }
});
function track<T extends { key: string }>(budgets: T[]): T[] {
  for (const budget of budgets) cleanupKeys.add(budget.key);
  return budgets;
}
async function fixture() {
  const email = 'otp-test-' + randomUUID() + '@example.invalid';
  const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
  const registrationId = (await pool.query(
    "INSERT INTO public.registrations(email,registration_method,status) VALUES($1,'email','pending') RETURNING id", [email])).rows[0].id as number;
  const close = async () => {
    await pool.query('DELETE FROM public.email_otps WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
  };
  try {
    const deviceId = (await pool.query(
      "INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type) VALUES($1,$2,'pending','initial') RETURNING id",
      [registrationId, mac])).rows[0].id as number;
    const token = randomBytes(32).toString('hex');
    const linkToken = createHash('sha256').update(token).digest('base64url');
    const otpId = (await pool.query(
      "INSERT INTO public.email_otps(registration_id,device_id,email,code,verify_token_hash,purpose,expires_at) VALUES($1,$2,$3,$5,$4,'initial_registration',clock_timestamp()+interval '10 minutes') RETURNING id",
      [registrationId, deviceId, email, createHash('sha256').update(linkToken).digest('hex'),
        hashEmailOtp('NEX7K2'.slice(0, config.otp.length), {
          registrationId, deviceId, email, purpose: 'initial_registration',
          verifyTokenHash: createHash('sha256').update(linkToken).digest('hex')
        }, config.security.hotspotCredentialEncryptionKey)])).rows[0].id as number;
    return { email, mac, registrationId, deviceId, token: linkToken, otpId, close };
  } catch (error) { await close(); throw error; }
}

test('Global email DB: parallel identities share the hourly cap and denied requests roll back every counter', { timeout: 20000 }, async () => {
  const isolatedSecret = randomBytes(32).toString('hex');
  const candidates = Array.from({ length: 12 }, () => track(sendBudgets(isolatedSecret,
    randomUUID() + '@example.invalid', randomUUID(), { maxPerHour: 3, maxPerDay: 20 })));
  const results = await Promise.all(candidates.map(budgets => reserveOtpBudgets(pool, budgets)));
  assert.equal(results.filter(result => result.allowed).length, 3);
  assert.equal(results.filter(result => !result.allowed).length, 9);
  const globals = candidates[0].slice(4);
  const counters = (await pool.query('SELECT budget_key,used FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[])',
    [globals.map(value => value.key)])).rows;
  assert.equal(counters.length, 2);
  for (const counter of counters) assert.equal(counter.used, 3);
  for (let index = 0; index < candidates.length; index++) {
    const local = candidates[index].slice(0, 4).map(value => value.key);
    const rows = (await pool.query('SELECT used FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[])', [local])).rows;
    assert.equal(rows.length, results[index].allowed ? 4 : 0);
    for (const row of rows) assert.equal(row.used, 1);
    const result = results[index];
    if (!result.allowed) assert.ok(result.retryAfter > 0 && result.retryAfter <= 3600);
  }
});

test('Global email DB: daily cap survives hourly expiry and resets only after its own expiry', { timeout: 20000 }, async () => {
  const isolatedSecret = randomBytes(32).toString('hex');
  const candidates = Array.from({ length: 6 }, () => track(sendBudgets(isolatedSecret,
    randomUUID() + '@example.invalid', randomUUID(), { maxPerHour: 2, maxPerDay: 3 })));
  const hourKey = candidates[0][4].key;
  const dayKey = candidates[0][5].key;
  const expire = async (key: string) => pool.query(
    "UPDATE public.email_otp_security_budgets SET expires_at=clock_timestamp()-interval '1 second' WHERE budget_key=$1", [key]);
  const snapshot = async () => (await pool.query(
    'SELECT budget_key,used,expires_at FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[]) ORDER BY budget_key',
    [candidates.flatMap(budgets => budgets.map(value => value.key))])).rows;
  assert.equal((await reserveOtpBudgets(pool, candidates[0])).allowed, true);
  assert.equal((await reserveOtpBudgets(pool, candidates[1])).allowed, true);
  await expire(hourKey);
  assert.equal((await reserveOtpBudgets(pool, candidates[2])).allowed, true);
  const before = await snapshot();
  const denied = await reserveOtpBudgets(pool, candidates[3]);
  assert.equal(denied.allowed, false);
  if (!denied.allowed) assert.ok(denied.retryAfter > 3600 && denied.retryAfter <= 86400);
  assert.deepEqual(await snapshot(), before);
  await expire(hourKey);
  const beforeSecondDenial = await snapshot();
  assert.equal((await reserveOtpBudgets(pool, candidates[4])).allowed, false);
  assert.deepEqual(await snapshot(), beforeSecondDenial);
  await expire(dayKey);
  assert.equal((await reserveOtpBudgets(pool, candidates[5])).allowed, true);
  const globals = (await pool.query('SELECT used FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[])', [[hourKey, dayKey]])).rows;
  assert.equal(globals.length, 2);
  for (const row of globals) assert.equal(row.used, 1);
});

test('OTP DB: twenty concurrent reservations admit exactly five', { timeout: 20000 }, async () => {
  const budgets = track([{ key: budgetKey(secret, 'concurrency-test', [randomUUID()]), maximum: 5, seconds: 60 }]);
  const results = await Promise.all(Array.from({ length: 20 }, () => reserveOtpBudgets(pool, budgets)));
  assert.equal(results.filter(result => result.allowed).length, 5);
  assert.equal((await pool.query('SELECT used FROM public.email_otp_security_budgets WHERE budget_key=$1', [budgets[0].key])).rows[0].used, 5);
});

test('OTP DB: changing device does not reset recipient send limit', async () => {
  const email = randomUUID() + '@example.invalid';
  const a = track(sendBudgets(secret, email, randomUUID()));
  const b = track(sendBudgets(secret, email, randomUUID()));
  assert.equal((await reserveOtpBudgets(pool, a)).allowed, true);
  const denied = await reserveOtpBudgets(pool, b);
  assert.equal(denied.allowed, false);
  if (!denied.allowed) assert.ok(denied.retryAfter > 0);
});

test('OTP HTTP DB: wrong codes persist, sixth request blocked despite IP change', { timeout: 20000 }, async (t) => {
  const f = await fixture();
  let routerIp = '192.168.10.1';
  t.mock.method(MikroTikClient.prototype, 'findHotspotHost', async (mac: string) =>
    mac === f.mac ? { address: routerIp, 'mac-address': f.mac } : null);
  const app = Fastify();
  try {
    await app.register(verifyEmailOtpRoutes);
    const budgets = track(verificationBudgets(secret, f.email, f.mac, f.otpId));
    const payload = { registrationId: f.registrationId, deviceId: f.deviceId, email: f.email, clientMac: f.mac, code: 'ZZZ2ZZ'.slice(0, config.otp.length) };
    for (let i = 0; i < 5; i++) {
      routerIp = '192.168.10.' + (i + 1);
      const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: routerIp, payload });
      assert.equal(response.statusCode, 400, response.body);
    }
    routerIp = '192.168.10.99';
    const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: routerIp, payload: { ...payload, code: 'NEX7K2'.slice(0, config.otp.length) } });
    assert.equal(response.statusCode, 429, response.body);
    assert.ok(Number(response.headers['retry-after']) > 0);
    assert.equal((await pool.query('SELECT used FROM public.email_otp_security_budgets WHERE budget_key=$1', [budgets[0].key])).rows[0].used, 5);
    assert.equal((await pool.query('SELECT consumed FROM public.email_otps WHERE id=$1', [f.otpId])).rows[0].consumed, false);
  } finally { await app.close(); await f.close(); }
});

test('OTP HTTP DB: invalidation revokes unused and consumed links', async () => {
  for (const consumed of [false, true]) {
    const f = await fixture();
    const app = Fastify();
    try {
      await pool.query('UPDATE public.email_otps SET consumed=$2 WHERE id=$1', [f.otpId, consumed]);
      await invalidateOpenOtpsForDevice(f.deviceId);
      const row = (await pool.query('SELECT consumed,verify_token_hash,expires_at FROM public.email_otps WHERE id=$1', [f.otpId])).rows[0];
      assert.equal(row.consumed, true);
      assert.equal(row.verify_token_hash, null);
      assert.equal(new Date(row.expires_at).getTime(), 0);
      await app.register(emailVerifyRoutes);
      for (const endpoint of ['/email/verify', '/email/connect']) {
        const url = endpoint + '?token=' + f.token;
        const preview = await app.inject({ method: 'GET', url });
        assert.equal(preview.statusCode, 200, preview.body);
        const response = await app.inject({ method: 'POST', url,
          headers: { origin: new URL(config.verifyPublicBaseUrl).origin,
            'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' }, payload: '\n' });
        assert.equal(response.statusCode, 400, response.body);
      }
    } finally { await app.close(); await f.close(); }
  }
});

import { setBudgetAlertHandler, type BudgetAlert } from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import { reserveSmsBudgets } from '../../../prod/src/lib/prod-src-lib-sms-registration.js';

test('Budget alarm DB: global budget alerts once at 80 percent and once when full, a 429 does not repeat it', async () => {
  const seen: BudgetAlert[] = [];
  setBudgetAlertHandler(alert => { seen.push(alert); });
  const secretKey = randomBytes(32).toString('hex');
  const key = budgetKey(secretKey, 'alarm-test-global', [randomUUID()]);
  const smsKey = budgetKey(secretKey, 'alarm-test-sms', [randomUUID()]);
  try {
    for (let i = 1; i <= 5; i++) {
      const result = await reserveOtpBudgets(pool, [{ key, maximum: 5, seconds: 60, alert: 'Alarm-Test E-Mail' }]);
      assert.equal(result.allowed, true, 'request ' + i);
    }
    assert.deepEqual(seen.map(a => [a.level, a.used]), [['warn', 4], ['full', 5]]);
    const blocked = await reserveOtpBudgets(pool, [{ key, maximum: 5, seconds: 60, alert: 'Alarm-Test E-Mail' }]);
    assert.equal(blocked.allowed, false);
    assert.equal(seen.length, 2);
    seen.length = 0;
    for (let i = 1; i <= 10; i++) {
      assert.deepEqual(await reserveSmsBudgets(pool, [{ key: smsKey, maximum: 10, seconds: 60, alert: 'Alarm-Test SMS' }]), { allowed: true });
    }
    assert.deepEqual(seen.map(a => [a.label, a.level, a.used, a.maximum]), [['Alarm-Test SMS', 'warn', 8, 10], ['Alarm-Test SMS', 'full', 10, 10]]);
  } finally {
    setBudgetAlertHandler(undefined);
    await pool.query('DELETE FROM public.email_otp_security_budgets WHERE budget_key = $1', [key]);
    await pool.query('DELETE FROM public.sms_otp_security_budgets WHERE budget_key = $1', [smsKey]);
  }
});

test('Budget alarm DB: a rolled-back reservation raises no alarm', async () => {
  const seen: BudgetAlert[] = [];
  setBudgetAlertHandler(alert => { seen.push(alert); });
  const secretKey = randomBytes(32).toString('hex');
  const full = budgetKey(secretKey, 'alarm-test-full', [randomUUID()]);
  const global = budgetKey(secretKey, 'alarm-test-rollback', [randomUUID()]);
  try {
    await reserveOtpBudgets(pool, [{ key: full, maximum: 1, seconds: 60 }]);
    const result = await reserveOtpBudgets(pool, [
      { key: global, maximum: 1, seconds: 60, alert: 'Alarm-Test Rollback' },
      { key: full, maximum: 1, seconds: 60 }
    ]);
    assert.equal(result.allowed, false);
    assert.deepEqual(seen, []);
    const row = await pool.query('SELECT 1 FROM public.email_otp_security_budgets WHERE budget_key = $1', [global]);
    assert.equal(row.rowCount, 0);
  } finally {
    setBudgetAlertHandler(undefined);
    await pool.query('DELETE FROM public.email_otp_security_budgets WHERE budget_key = ANY($1::text[])', [[full, global]]);
  }
});
