import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import Fastify from 'fastify';
import { pool, sql, withTransaction } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import * as access from '../../../prod/src/lib/prod-src-lib-guest-access.js';
import * as credentials from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';
import * as otpCrypto from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import * as i18n from '../../../prod/src/lib/prod-src-lib-i18n.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const row = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(row.db, 'guest_portal_test'); assert.equal(row.role, 'guest_portal_test_runner');
});
after(async () => { await pool.end(); });
const source = readFileSync(new URL('../../../../prod/src/routes/prod-src-routes-register.ts', import.meta.url), 'utf8');
const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
type Mode = 'initial' | 'resend' | 'additional';
type Outcome = 'accepted' | 'outcome_unknown' | 'rejected';
const marker = 'PRIVATE_DISPATCH_FAILURE';

async function scenario(mode: Mode, outcome: Outcome, fault?: 'save' | 'transport' | 'invalidate' | 'registration' | 'otp') {
  const email = 'dispatch-' + randomUUID() + '@example.invalid';
  const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
  let registrationId: number | undefined, deviceId: number | undefined;
  const endsAt = new Date(Date.now() + 3600000);
  const app = Fastify({ logger: false });
  let dispatches = 0, captured: any;
  let faultHits = 0;
  const fail = () => { faultHits++; throw new Error(marker); };
  let originalId: number | undefined;
  const cleanup = async () => {
    await app.close();
    const ids = (await pool.query('SELECT id FROM public.registrations WHERE email=$1', [email])).rows.map(r => r.id);
    for (const id of ids) {
      await pool.query('DELETE FROM public.email_otps WHERE registration_id=$1', [id]);
      await pool.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [id]);
      await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [id]);
      await pool.query('DELETE FROM public.registrations WHERE id=$1', [id]);
    }
  };
  try {
    if (mode !== 'initial') {
      registrationId = (await pool.query("INSERT INTO public.registrations(email,registration_method,status,expires_at) VALUES($1,'email',$2,$3) RETURNING id", [email, mode === 'additional' ? 'verified' : 'pending', endsAt])).rows[0].id;
    }
    if (mode === 'resend') {
      deviceId = (await pool.query("INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type) VALUES($1,$2,'pending','initial') RETURNING id", [registrationId, mac])).rows[0].id;
      originalId = (await pool.query("INSERT INTO public.email_otps(registration_id,device_id,email,code,verify_token_hash,purpose,expires_at) VALUES($1,$2,$3,'legacy',$4,'initial_registration',$5) RETURNING id", [registrationId, deviceId, email, credentials.sha256('old-token'), endsAt])).rows[0].id;
    }
    if (mode === 'additional') {
      const activeMac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
      const activeDeviceId = (await pool.query(
        "INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type,verified_at,activated_at) VALUES($1,$2,'active','initial',clock_timestamp(),clock_timestamp()) RETURNING id",
        [registrationId, activeMac])).rows[0].id;
      const encrypted = credentials.encryptCredential('test-only-hotspot-password');
      await pool.query(`INSERT INTO public.hotspot_logins
        (registration_id,device_id,mikrotik_username,password_ciphertext,password_iv,password_tag,profile,login_method,active,starts_at,ends_at)
        VALUES($1,$2,$3,$4,$5,$6,'day','email_otp',true,clock_timestamp(),$7)`,
        [registrationId, activeDeviceId, 'fixture-' + randomUUID(), encrypted.ciphertext, encrypted.iv, encrypted.tag, endsAt]);
    }
    const textOf = (query: unknown): string => (typeof query === 'string' ? query : (query as { text: string }).text).replace(/\s+/g, ' ').trim();
    const faultPool = new Proxy(pool, { get(target, key) {
      if (key === 'query') return (query: unknown, ...rest: unknown[]) => {
        if (fault === 'save' && textOf(query).startsWith('UPDATE email_otps SET dispatch_status')) fail();
        return (target.query as any)(query, ...rest);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const faultTransaction = (work: (tx: any) => Promise<unknown>) => withTransaction(async tx => work(new Proxy(tx, { get(target, key) {
      if (key === 'query') return (query: unknown, ...rest: unknown[]) => {
        const text = textOf(query);
        if (fault === 'registration' && text.startsWith('UPDATE public.registrations')) fail();
        if (fault === 'otp' && text.startsWith('INSERT INTO email_otps')) fail();
        return (target.query as any)(query, ...rest);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } })));
    const modules: Record<string, any> = {
      '../prod-src-config.js': { config },
      '../db/prod-src-db-index.js': { pool: faultPool, sql, withTransaction: faultTransaction },
      '../lib/prod-src-lib-email-otp-crypto.js': otpCrypto,
      '../lib/prod-src-lib-i18n.js': i18n,
      '../lib/prod-src-lib-credential-crypto.js': credentials,
      '../lib/prod-src-lib-mikrotik-client.js': { MikroTikClient: class {} },
      '../lib/prod-src-lib-sms-device-authorization.js': {
        createSmsDeviceAuthorization: () => async () => {}, SmsDeviceAuthorizationError: class extends Error {}
      },
      '../lib/prod-src-lib-otp-security-budget.js': { sendBudgets: () => [], reserveOtpBudgets: async () => ({ allowed: true }) },
      '../lib/prod-src-lib-guest-access.js': access,
      '../lib/prod-src-lib-mail.js': { dispatchOtpEmail: async (input: any) => {
        dispatches++; captured = input;
        const beforeSend = (await pool.query('SELECT registration_id,dispatch_status FROM public.email_otps WHERE verify_token_hash=$1', [credentials.sha256(input.verificationToken)])).rows;
        assert.equal(beforeSend.length, 1); assert.equal(beforeSend[0].dispatch_status, 'pending');
        const lockClient = await pool.connect();
        try {
          await lockClient.query('BEGIN');
          for (const query of [
            { text: "SELECT pg_try_advisory_xact_lock(hashtext('guest-portal:email-identity'),hashtext($1)) AS acquired", values: [email] },
            { text: "SELECT pg_try_advisory_xact_lock(hashtext('guest-portal:email-device'),hashtext($1)) AS acquired", values: [mac] },
            { text: 'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', values: [beforeSend[0].registration_id] }
          ]) assert.equal((await lockClient.query(query)).rows[0].acquired, true, 'SMTP must not hold registration locks');
        } finally { await lockClient.query('ROLLBACK'); lockClient.release(); }
        if (fault === 'transport') fail();
        if (fault === 'invalidate') await pool.query('UPDATE public.email_otps SET consumed=true,consumed_at=clock_timestamp(),verify_token_hash=NULL,expires_at=to_timestamp(0) WHERE verify_token_hash=$1', [credentials.sha256(input.verificationToken)]);
        return { status: outcome, acceptedAt: outcome === 'accepted' ? new Date() : null };
      } }
    };
    const exports: Record<string, any> = {};
    new Script(javascript).runInNewContext({ exports, module: { exports }, Date, Error, Buffer,
      require(name: string) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; }
    }, { timeout: 1000 });
    await exports.registerRoutes(app);
    const snapshot = async () => (await pool.query('SELECT to_jsonb(r) AS registration,to_jsonb(d) AS device,to_jsonb(o) AS otp FROM public.registrations r LEFT JOIN public.registration_devices d ON d.registration_id=r.id LEFT JOIN public.email_otps o ON o.device_id=d.id WHERE r.email=$1 ORDER BY d.id,o.id', [email])).rows;
    const beforeSnapshot = await snapshot();
    const response = await app.inject({ method: 'POST', url: '/register', payload: { email, clientMac: mac, fullName: 'Updated name' } });
    assert.equal(response.body.includes(marker), false);
    if (fault === 'registration' || fault === 'otp') {
      assert.equal(faultHits, 1, 'The transaction fault must actually be reached');
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().status, 'error');
      assert.match(response.json().message, /Es wurde keine neue Bestätigungs-E-Mail angefordert/);
      assert.equal(dispatches, 0);
      if (fault === 'registration') assert.equal(beforeSnapshot.length, 1);
      assert.deepEqual(await snapshot(), beforeSnapshot);
      return;
    }
    assert.equal(dispatches, 1);
    if (fault === 'save' || fault === 'transport') assert.equal(faultHits, 1, 'The dispatch fault must actually be reached');
    const rows = (await pool.query('SELECT * FROM public.email_otps WHERE email=$1 ORDER BY id', [email])).rows;
    const row = rows.at(-1)!; assert.ok(row);
    assert.equal(row.purpose, mode === 'additional' ? 'additional_device' : 'initial_registration');
    assert.equal(captured.to, email); assert.equal(captured.requestType, mode === 'additional' ? 'additional' : 'initial');
    if (mode !== 'initial') assert.equal(row.registration_id, registrationId, 'Existing registration must be reused');
    if (mode === 'additional') assert.equal(captured.activeDeviceCount, 1);
    if (originalId) {
      const old = rows.find(r => r.id === originalId)!;
      assert.equal(old.consumed, true); assert.equal(old.verify_token_hash, null);
      assert.equal(new Date(old.expires_at).getTime(), 0);
    }
    if (fault === 'save' || fault === 'transport') {
      assert.equal(response.statusCode, 502); assert.equal(response.json().status, 'error');
      assert.equal(row.dispatch_status, 'pending'); assert.equal(row.accepted_at, null);
    } else if (fault === 'invalidate') {
      // Superseded while the mail was in flight: no success, no accepted status on a dead code.
      assert.equal(response.statusCode, 409); assert.equal(response.json().status, 'error');
      assert.equal(row.dispatch_status, 'pending'); assert.equal(row.accepted_at, null);
    } else {
      assert.equal(row.dispatch_status, outcome);
      assert.equal(row.accepted_at !== null, outcome === 'accepted');
      if (outcome === 'rejected') { assert.equal(response.statusCode, 502); assert.equal(response.json().status, 'error'); }
      else {
        assert.equal(response.statusCode, outcome === 'accepted' ? 201 : 202);
        assert.equal(response.json().delivery, outcome === 'accepted' ? 'accepted' : 'uncertain');
        assert.equal(response.json().registrationId, row.registration_id); assert.equal(response.json().deviceId, row.device_id);
        assert.equal(response.json().status, 'ok');
        assert.deepEqual(Object.keys(response.json()).sort(),
          ['status', 'delivery', 'message', 'registrationId', 'deviceId', 'otpExpiresAt'].sort());
        for (const field of ['endsAt', 'activeDeviceCount', 'remainingDeviceSlots', 'requestType', 'accessDurationHours'] as const) {
          assert.equal(Object.hasOwn(response.json(), field), false, 'Unverified response must omit ' + field);
        }
      }
    }
    if (outcome === 'rejected' || fault === 'invalidate') {
      assert.equal(row.consumed, true); assert.equal(row.verify_token_hash, null);
      assert.equal(new Date(row.expires_at).getTime(), 0);
    } else {
      assert.equal(row.consumed, false); assert.equal(row.verify_token_hash, credentials.sha256(captured.verificationToken));
      assert.ok(new Date(row.expires_at).getTime() > Date.now());
      assert.equal(otpCrypto.verifyEmailOtp(captured.otpCode, row.code, {
        registrationId: row.registration_id, deviceId: row.device_id, email, purpose: row.purpose,
        verifyTokenHash: row.verify_token_hash
      }, config.security.hotspotCredentialEncryptionKey), true);
    }
    const parent = (await pool.query('SELECT status FROM public.registrations WHERE id=$1', [row.registration_id])).rows[0];
    const device = (await pool.query('SELECT status FROM public.registration_devices WHERE id=$1', [row.device_id])).rows[0];
    assert.equal(parent.status, mode === 'additional' ? 'verified' : 'pending'); assert.equal(device.status, 'pending');
  } finally { await cleanup(); }
}
test('Email registration HTTP DB: failed registration update hides internal errors and preserves existing OTP and device', { timeout: 15000 }, async () => {
  await scenario('resend', 'accepted', 'registration');
});
for (const mode of ['initial', 'resend', 'additional'] as const) {
  for (const outcome of ['accepted', 'outcome_unknown', 'rejected'] as const) {
    test(`Email dispatch HTTP DB: ${mode} ${outcome}`, { timeout: 15000 }, async () => scenario(mode, outcome));
  }
  for (const fault of ['save', 'transport'] as const) {
    test(`Email dispatch HTTP DB: ${mode} ${fault} failure is sanitized and never retried`, { timeout: 15000 }, async () => scenario(mode, 'accepted', fault));
  }
  test(`Email dispatch HTTP DB: ${mode} late acceptance never revives an invalidated OTP and answers 409`, { timeout: 15000 }, async () => scenario(mode, 'accepted', 'invalidate'));
  test(`Email transaction DB: ${mode} OTP insertion failure rolls back registration and device changes`, { timeout: 15000 }, async () => scenario(mode, 'accepted', 'otp'));
}

test('Email transaction DB: parallel requests across independent connections leave exactly one usable code', { timeout: 20000 }, async () => {
  const email = 'parallel-' + randomUUID() + '@example.invalid';
  const tree = ts.createSourceFile('register.ts', source, ts.ScriptTarget.ES2022, true);
  const names = ['RegistrationError', 'generateOtp', 'createOtpForDevice', 'prepareEmailRegistration'];
  const declarations = names.map(name => {
    const found = tree.statements.filter(node =>
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name);
    assert.equal(found.length, 1, 'Production declaration must be unique: ' + name);
    return found[0]!.getText(tree);
  });
  const compiled = ts.transpileModule(declarations.join('\n') + '\nexports.prepare = prepareEmailRegistration;',
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, any> = {};
  new Script(compiled).runInNewContext({ exports, withTransaction, config, sql, createEmailOtp: otpCrypto.createEmailOtp,
    hashEmailOtp: otpCrypto.hashEmailOtp, createVerificationToken: credentials.createVerificationToken,
    sha256: credentials.sha256, assertDeviceLimit: access.assertDeviceLimit, t: i18n.t, Date, Error
  }, { timeout: 1000 });
  try {
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => exports.prepare({
      email, phone: null, fullName: null, requestedHolidayGuest: false, clientIp: '192.168.10.31',
      clientMac: '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase()
    })));
    // A newer request replaces the open code of another device (audit F4): nobody is locked out, but at the end
    // exactly one device keeps a usable code for the address.
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
    const open = (await pool.query(`SELECT count(*)::integer AS count FROM public.email_otps o
      JOIN public.registration_devices d ON d.id=o.device_id
      WHERE o.email=$1 AND o.consumed=false AND o.expires_at>clock_timestamp() AND d.status='pending'`, [email])).rows[0].count;
    assert.equal(open, 1);
    const rows = (await pool.query(`SELECT r.id,count(DISTINCT d.id)::integer AS devices,
      count(DISTINCT o.id)::integer AS otps FROM public.registrations r
      JOIN public.registration_devices d ON d.registration_id=r.id
      JOIN public.email_otps o ON o.device_id=d.id WHERE r.email=$1 GROUP BY r.id`, [email])).rows;
    assert.equal(rows.length, 4);
    for (const row of rows) { assert.equal(row.devices, 1); assert.equal(row.otps, 1); }
    const later = await exports.prepare({ email, phone: null, fullName: null, requestedHolidayGuest: false, clientIp: '192.168.10.31',
      clientMac: '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase() });
    assert.equal(later.replacedPending.length, 1, 'the previous open code is reported as replaced');
    const stillOpen = (await pool.query(`SELECT count(*)::integer AS count FROM public.email_otps o
      JOIN public.registration_devices d ON d.id=o.device_id
      WHERE o.email=$1 AND o.consumed=false AND o.expires_at>clock_timestamp() AND d.status='pending'`, [email])).rows[0].count;
    assert.equal(stillOpen, 1);
  } finally {
    const ids = (await pool.query('SELECT id FROM public.registrations WHERE email=$1', [email])).rows.map(row => row.id);
    for (const id of ids) {
      await pool.query('DELETE FROM public.email_otps WHERE registration_id=$1', [id]);
      await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [id]);
      await pool.query('DELETE FROM public.registrations WHERE id=$1', [id]);
    }
  }
});
