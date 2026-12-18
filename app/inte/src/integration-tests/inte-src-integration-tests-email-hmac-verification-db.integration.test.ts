import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import Fastify from 'fastify';
import { pool, sql, withTransaction } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import * as access from '../../../prod/src/lib/prod-src-lib-guest-access.js';
import * as budgets from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import * as crypto from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import { PublicHttpError } from '../../../prod/src/lib/prod-src-lib-http-errors.js';
import * as authorization from '../../../prod/src/lib/prod-src-lib-sms-device-authorization.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
});
after(async () => { await pool.end(); });
async function fixture(additional = false) {
  const email = 'email-hmac-' + randomUUID() + '@example.invalid';
  const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
  const registrationId = (await pool.query("INSERT INTO public.registrations(email,registration_method,status) VALUES($1,'email',$2) RETURNING id", [email, additional ? 'verified' : 'pending'])).rows[0].id as number;
  let keys: string[] = [];
  const close = async () => {
    if (keys.length) await pool.query('DELETE FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[])', [keys]);
    await pool.query('DELETE FROM public.email_otps WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
  };
  try {
    const deviceId = (await pool.query("INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type) VALUES($1,$2,'pending',$3) RETURNING id", [registrationId, mac, additional ? 'additional' : 'initial'])).rows[0].id as number;
    const purpose = additional ? 'additional_device' as const : 'initial_registration' as const;
    const token = randomBytes(32).toString('base64url');
    const verifyTokenHash = createHash('sha256').update(token).digest('hex');
    const context = { registrationId, deviceId, email, purpose, verifyTokenHash };
    const code = 'NEX7K2'.slice(0, config.otp.length);
    const codeHash = crypto.hashEmailOtp(code, context, config.security.hotspotCredentialEncryptionKey);
    const otpId = (await pool.query("INSERT INTO public.email_otps(registration_id,device_id,email,code,verify_token_hash,purpose,expires_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes') RETURNING id", [registrationId, deviceId, email, codeHash, verifyTokenHash, purpose])).rows[0].id as number;
    keys = budgets.verificationBudgets(config.security.hotspotCredentialEncryptionKey, email, mac, otpId).map(value => value.key);
    return { registrationId, deviceId, otpId, codeHash, token, close, payload: { registrationId, deviceId, email, clientMac: mac, code: code.toLowerCase() } };
  } catch (error) { await close(); throw error; }
}
async function application(targetMac: string, link = false) {
  const activations: number[][] = [];
  const modules: Record<string, unknown> = {
    '../prod-src-config.js': { config }, '../db/prod-src-db-index.js': { pool, sql, withTransaction },
    '../lib/prod-src-lib-sms-device-authorization.js': authorization,
    '../lib/prod-src-lib-http-errors.js': { PublicHttpError },
    '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: class {
      async findHotspotHost(mac: string) {
        return mac === targetMac ? { address: '192.168.10.21', 'mac-address': targetMac } : null;
      }
    } },
    '../lib/prod-src-lib-guest-access.js': access,
    '../lib/prod-src-lib-credential-crypto.js': { sha256: (value: string) => createHash('sha256').update(value).digest('hex') },
    '../lib/prod-src-lib-otp-security-budget.js': budgets, '../lib/prod-src-lib-email-otp-crypto.js': crypto,
    './prod-src-routes-activate-hotspot-access.js': { async activateAndLoginHotspotAccess(registrationId: number, _logger: unknown, deviceId: number) {
      const row = (await pool.query('SELECT o.consumed,d.status,r.status AS registration_status FROM public.email_otps o JOIN public.registration_devices d ON d.id=o.device_id JOIN public.registrations r ON r.id=o.registration_id WHERE o.registration_id=$1 AND o.device_id=$2', [registrationId, deviceId])).rows[0];
      assert.equal(row.consumed, true); assert.equal(row.status, 'verified'); assert.equal(row.registration_status, 'verified');
      activations.push([registrationId, deviceId]); return { status: 'ok' };
    } }
  };
  const routeFile = link ? 'prod-src-routes-email-verify.ts' : 'prod-src-routes-verify-email-otp.ts';
  const source = readFileSync(new URL('../../../../prod/src/routes/' + routeFile, import.meta.url), 'utf8');
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, any> = {};
  new Script(javascript).runInNewContext({ exports, Date, Error, Buffer, URL, require(name: string) { if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected dependency: ' + name); return modules[name]; } }, { timeout: 1000 });
  const app = Fastify({ logger: false });
  await app.register(link ? exports.emailVerifyRoutes : exports.verifyEmailOtpRoutes);
  return { app, activations };
}

test('Email link eligibility DB: accepted and uncertain links support separate receivers and idempotent confirmation', { timeout: 20000 }, async () => {
  for (const additional of [false, true]) for (const dispatch of ['accepted', 'outcome_unknown']) for (const receiver of ['192.168.10.21', '203.0.113.80']) {
    const f = await fixture(additional);
    const { app, activations } = await application(f.payload.clientMac, true);
    try {
      await pool.query('UPDATE public.email_otps SET dispatch_status=$2,accepted_at=$3 WHERE id=$1',
        [f.otpId, dispatch, dispatch === 'accepted' ? new Date() : null]);
      const postLink = (endpoint: string) => app.inject({ method: 'POST', url: endpoint + '?token=' + f.token,
        remoteAddress: receiver, headers: { origin: new URL(config.verifyPublicBaseUrl).origin,
          'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' }, payload: '\n' });
      assert.equal((await postLink('/email/verify')).statusCode, 200);
      const snapshot = async () => (await pool.query(`SELECT d.verified_at,o.consumed_at,o.consumed
        FROM public.registration_devices d JOIN public.email_otps o ON o.device_id=d.id WHERE o.id=$1`, [f.otpId])).rows;
      const verified = await snapshot();
      assert.equal(verified.length, 1); assert.equal(verified[0].consumed, true);
      assert.equal((await postLink('/email/verify')).statusCode, 200);
      assert.deepEqual(await snapshot(), verified);
      assert.equal(activations.length, 0);
      assert.equal((await postLink('/email/connect')).statusCode, 200);
      assert.deepEqual(activations, [[f.registrationId, f.deviceId]]);
    } finally { await app.close(); await f.close(); }
  }
});

test('Email link eligibility DB: invalid states cannot verify or activate and GET/HEAD remain read-only', { timeout: 20000 }, async () => {
  for (const endpoint of ['/email/verify', '/email/connect']) for (const mode of ['pending', 'rejected', 'revoked', 'expired_access', 'wrong_method', 'wrong_purpose', 'cancelled_device']) {
    const f = await fixture();
    const { app, activations } = await application(f.payload.clientMac, true);
    let revocationId: string | undefined;
    try {
      if (endpoint === '/email/connect') {
        await pool.query("UPDATE public.registrations SET status='verified',verified_at=clock_timestamp() WHERE id=$1", [f.registrationId]);
        await pool.query("UPDATE public.registration_devices SET status='verified',verified_at=clock_timestamp() WHERE id=$1", [f.deviceId]);
        await pool.query('UPDATE public.email_otps SET consumed=true,consumed_at=clock_timestamp() WHERE id=$1', [f.otpId]);
      }
      if (mode === 'pending' || mode === 'rejected') await pool.query('UPDATE public.email_otps SET dispatch_status=$2,accepted_at=NULL WHERE id=$1', [f.otpId, mode]);
      if (mode === 'expired_access') await pool.query("UPDATE public.registrations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.registrationId]);
      if (mode === 'wrong_method') await pool.query("UPDATE public.registrations SET registration_method='qr' WHERE id=$1", [f.registrationId]);
      if (mode === 'wrong_purpose') await pool.query("UPDATE public.email_otps SET purpose='additional_device' WHERE id=$1", [f.otpId]);
      if (mode === 'cancelled_device') await pool.query("UPDATE public.registration_devices SET status='cancelled' WHERE id=$1", [f.deviceId]);
      if (mode === 'revoked') {
        revocationId = randomUUID();
        await pool.query(`WITH operation AS (
          INSERT INTO public.guest_access_operations(id,registration_id,idempotency_key,requested_by)
          VALUES($2::uuid,$1::integer,$2::text,'test:email-link-eligibility') RETURNING id
        ) UPDATE public.registrations SET access_revoked_at=clock_timestamp(),
          access_revocation_operation_id=operation.id FROM operation WHERE registrations.id=$1`, [f.registrationId, revocationId]);
      }
      const snapshot = async () => (await pool.query(`SELECT to_jsonb(r) AS registration,to_jsonb(d) AS device,to_jsonb(o) AS otp
        FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
        JOIN public.email_otps o ON o.device_id=d.id WHERE o.id=$1`, [f.otpId])).rows;
      const before = await snapshot(); assert.equal(before.length, 1);
      const url = endpoint + '?token=' + f.token;
      for (const method of ['GET', 'HEAD'] as const) {
        const preview = await app.inject({ method, url, remoteAddress: '203.0.113.80' });
        assert.equal(preview.statusCode, 200, preview.body);
        if (method === 'HEAD') assert.equal(preview.body, '');
      }
      assert.deepEqual(await snapshot(), before);
      const response = await app.inject({ method: 'POST', url, remoteAddress: '203.0.113.80',
        headers: { origin: new URL(config.verifyPublicBaseUrl).origin, 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' }, payload: '\n' });
      assert.equal(response.statusCode, 400, endpoint + ' ' + mode + ': ' + response.body);
      assert.deepEqual(activations, []);
      assert.deepEqual(await snapshot(), before);
    } finally {
      await app.close();
      if (revocationId) {
        await pool.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [f.registrationId]);
        await pool.query('DELETE FROM public.guest_access_operations WHERE id=$1', [revocationId]);
      }
      await f.close();
    }
  }
});

test('Email eligibility DB: accepted and uncertain dispatches still verify initial and additional devices', { timeout: 20000 }, async () => {
  for (const additional of [false, true]) for (const dispatch of ['accepted', 'outcome_unknown']) {
    const f = await fixture(additional);
    const { app, activations } = await application(f.payload.clientMac);
    try {
      await pool.query('UPDATE public.email_otps SET dispatch_status=$2,accepted_at=$3 WHERE id=$1',
        [f.otpId, dispatch, dispatch === 'accepted' ? new Date() : null]);
      const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(activations, [[f.registrationId, f.deviceId]]);
    } finally { await app.close(); await f.close(); }
  }
});

test('Email eligibility DB: invalid dispatch, revoked or expired access and mismatched context never consume or activate', { timeout: 20000 }, async () => {
  for (const additional of [false, true]) for (const mode of ['pending', 'rejected', 'revoked', 'expired_access', 'wrong_method', 'wrong_purpose', 'cancelled_device']) {
    const f = await fixture(additional);
    const { app, activations } = await application(f.payload.clientMac);
    let revocationId: string | undefined;
    try {
      if (mode === 'pending' || mode === 'rejected') await pool.query(
        'UPDATE public.email_otps SET dispatch_status=$2,accepted_at=NULL WHERE id=$1', [f.otpId, mode]);
      if (mode === 'expired_access') await pool.query(
        "UPDATE public.registrations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.registrationId]);
      if (mode === 'wrong_method') await pool.query("UPDATE public.registrations SET registration_method='qr' WHERE id=$1", [f.registrationId]);
      if (mode === 'cancelled_device') await pool.query("UPDATE public.registration_devices SET status='cancelled' WHERE id=$1", [f.deviceId]);
      if (mode === 'wrong_purpose') {
        const purpose = additional ? 'initial_registration' : 'additional_device';
        const tokenHash = (await pool.query('SELECT verify_token_hash FROM public.email_otps WHERE id=$1', [f.otpId])).rows[0].verify_token_hash;
        const hash = crypto.hashEmailOtp(f.payload.code, { registrationId: f.registrationId, deviceId: f.deviceId,
          email: f.payload.email, purpose, verifyTokenHash: tokenHash }, config.security.hotspotCredentialEncryptionKey);
        await pool.query('UPDATE public.email_otps SET purpose=$2,code=$3 WHERE id=$1', [f.otpId, purpose, hash]);
      }
      if (mode === 'revoked') {
        revocationId = randomUUID();
        await pool.query(`WITH operation AS (
          INSERT INTO public.guest_access_operations(id,registration_id,idempotency_key,requested_by)
          VALUES($2::uuid,$1::integer,$2::text,'test:email-eligibility') RETURNING id
        ) UPDATE public.registrations SET access_revoked_at=clock_timestamp(),
          access_revocation_operation_id=operation.id FROM operation WHERE registrations.id=$1`, [f.registrationId, revocationId]);
      }
      const snapshot = async () => (await pool.query(`SELECT to_jsonb(r) AS registration,to_jsonb(d) AS device,to_jsonb(o) AS otp
        FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
        JOIN public.email_otps o ON o.device_id=d.id WHERE o.id=$1`, [f.otpId])).rows;
      const before = await snapshot();
      assert.equal(before.length, 1);
      const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload });
      assert.equal(response.statusCode, 400, mode + ': ' + response.body);
      assert.deepEqual(activations, [], mode);
      assert.deepEqual(await snapshot(), before, mode + ': rejection must not modify registration, device or OTP');
      const keys = budgets.verificationBudgets(config.security.hotspotCredentialEncryptionKey,
        f.payload.email, f.payload.clientMac, f.otpId).map(value => value.key);
      assert.equal((await pool.query('SELECT count(*)::integer AS count FROM public.email_otp_security_budgets WHERE budget_key=ANY($1::text[])', [keys])).rows[0].count, 0);
    } finally {
      await app.close();
      if (revocationId) {
        await pool.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [f.registrationId]);
        await pool.query('DELETE FROM public.guest_access_operations WHERE id=$1', [revocationId]);
      }
      await f.close();
    }
  }
});

test('Email HMAC DB: initial and additional requests commit verification before activation and reject replay', { timeout: 20000 }, async () => {
  for (const additional of [false, true]) {
    const f = await fixture(additional);
    const { app, activations } = await application(f.payload.clientMac);
    try {
      const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().requestType, additional ? 'additional' : 'initial');
      assert.deepEqual(activations, [[f.registrationId, f.deviceId]]);
      const replay = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload });
      assert.equal(replay.statusCode, 400, replay.body);
      assert.equal(activations.length, 1);
    } finally { await app.close(); await f.close(); }
  }
});

test('Email HMAC DB: four parallel correct submissions consume once and activate exactly once', { timeout: 20000 }, async () => {
  const f = await fixture();
  const { app, activations } = await application(f.payload.clientMac);
  try {
    const responses = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload })));
    assert.equal(responses.filter(response => response.statusCode === 200).length, 1);
    for (const response of responses.filter(response => response.statusCode !== 200)) assert.equal(response.statusCode, 400, response.body);
    assert.deepEqual(activations, [[f.registrationId, f.deviceId]]);
    const row = (await pool.query('SELECT consumed,consumed_at FROM public.email_otps WHERE id=$1', [f.otpId])).rows[0];
    assert.equal(row.consumed, true); assert.ok(row.consumed_at);
  } finally { await app.close(); await f.close(); }
});

test('Email HMAC DB: plaintext, expiry and transplanted HMAC never verify or activate', { timeout: 20000 }, async () => {
  for (const mode of ['plaintext', 'expired', 'transplant']) {
    const f = await fixture();
    const other = await fixture();
    const { app, activations } = await application(f.payload.clientMac);
    try {
      if (mode === 'expired') await pool.query("UPDATE public.email_otps SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.otpId]);
      else await pool.query('UPDATE public.email_otps SET code=$2 WHERE id=$1', [f.otpId, mode === 'plaintext' ? f.payload.code.toUpperCase() : other.codeHash]);
      const response = await app.inject({ method: 'POST', url: '/verify-email-otp', remoteAddress: '192.168.10.21', payload: f.payload });
      assert.equal(response.statusCode, 400, response.body);
      assert.deepEqual(activations, []);
      const row = (await pool.query('SELECT o.consumed,d.status,r.status AS registration_status FROM public.email_otps o JOIN public.registration_devices d ON d.id=o.device_id JOIN public.registrations r ON r.id=o.registration_id WHERE o.id=$1', [f.otpId])).rows[0];
      assert.equal(row.consumed, false); assert.equal(row.status, 'pending'); assert.equal(row.registration_status, 'pending');
    } finally { await app.close(); await f.close(); await other.close(); }
  }
});
